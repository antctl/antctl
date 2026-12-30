// The UI's frame (P38 point 6; DESIGN A10 "The UI"; FR-17), drawn with Ink: a header, the tree on the
// left (every row carries its own history, P43), the selected item itself on the right (its terminal
// or log, a command's output, a question, a run), and a key bar. Below 100 columns the tree stacks
// above the right side. Everything shown comes from
// src/ui/model.ts as lines of coloured pieces; this file keeps the state, the keys and the mouse,
// and draws.
import { Box, render, Text, useApp, useInput, useWindowSize, type Instance, type Key } from 'ink';
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { TO_YOU, type TreeData, type TreeNode } from '../tree/build.js';
import type { Timeline } from '../tree/timeline.js';
import type { StepGiven } from '../flows/step-gets.js';
import { shortId } from '../cli/ids.js';
import { LOGO_LINES } from '../logo.js';
import { COMMAND } from '../name.js';
import { tokensText } from '../scorecard/tokens.js';
import { chatLines, textLines, type ChatLines } from './chat.js';
import { firstScreen, type ReadyHere } from './first-screen.js';
import { copiedText, type Copied } from './clipboard.js';
import type { ColorDepth } from './color.js';
import { Lines } from './draw-lines.js';
import {
  fitLine,
  lineWidth,
  pad,
  takeCols,
  textWidth,
  titleLine,
  wrapLine,
  wrapText,
} from './lines.js';
import {
  HELP_LINES,
  groupLabel,
  allRows,
  below,
  edgeSelect,
  clockText,
  failedCommand,
  heldReason,
  isHeld,
  lastStep,
  questionWords,
  sameFolder,
  withoutCommand,
  durationText,
  spanClock,
  folderName,
  foldKey,
  geometry,
  headerFacts,
  nextWaiting,
  headerLine,
  hiddenScope,
  hideKey,
  isLive,
  firstHints,
  helpHints,
  keyHints,
  lookOf,
  stateWords,
  answerIn,
  moveSelect,
  nodeOf,
  PAGE,
  pageSelect,
  rootSummary,
  rowName,
  rowsOf,
  rowTitle,
  startedBy,
  STATE_W,
  STATE_WORDS,
  stopScope,
  type Geometry,
  type Header,
  type Line,
  type Row,
  type Seg,
  type Tone,
} from './model.js';
import {
  arrowCol,
  layoutTree,
  lastTop,
  rowAtLine,
  topFor,
  treeLines,
  type TreeLayout,
} from './tree-lines.js';
import { markedLine, Selection, type Side } from './select.js';
import type { HiddenStore } from './hidden.js';
import { isWheel, type UiMouse, type TerminalEvent } from './mouse.js';
import { Setup } from './setup/screen.js';
import { SUGGEST } from './setup/types.js';
import type { UiSource, Watch } from './source.js';
import { rowKey, type Act, type ActResult, type JobFile } from './act.js';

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
  /** Puts selected text on the clipboard (P64). */
  copy?: ((text: string) => Promise<Copied>) | undefined;
}

/** What a narrow window drops from the key bar, the first first; the help lists them all. */
const DROPPED_KEYS = ['[ ]', 'pgup/dn', 'x', 't'];
/** Dropped too when even the short `enter open` leaves no room for `tab`, `?` and `q`. */
const DROPPED_LAST = ['←→', 'X', '↑↓'];

/** What a click on a part of the key bar presses: from column `from` up to `to`, from 0. */
interface KeyArea {
  from: number;
  to: number;
  input: string;
  key: Partial<Key>;
}

/** The hints with two keys: each key's own part can be clicked, the word beside them not. */
const PAIRS: Record<string, [string, string, Partial<Key>][]> = {
  '↑↓': [
    ['↑', '', { upArrow: true }],
    ['↓', '', { downArrow: true }],
  ],
  '←→': [
    ['←', '', { leftArrow: true }],
    ['→', '', { rightArrow: true }],
  ],
  'pgup/dn': [
    ['pgup/', '', { pageUp: true }],
    ['dn', '', { pageDown: true }],
  ],
  '[ ]': [
    ['[ ', '[', {}],
    [']', ']', {}],
  ],
};
const NAMED_KEYS: Record<string, Partial<Key>> = { enter: { return: true }, tab: { tab: true } };

/** Where each key of the bar is, from its drawn pieces: a key, then its word. */
function keyAreas(line: Line, width: number): KeyArea[] {
  const areas: KeyArea[] = [];
  let at = 0;
  line.forEach((seg, i) => {
    const from = at;
    at += textWidth(seg.t);
    if (seg.tone !== 'accent' || at > width) return;
    const pair = PAIRS[seg.t];
    if (pair) {
      let x = from;
      for (const [text, input, key] of pair) {
        const w = textWidth(text);
        areas.push({ from: x, to: x + w, input, key });
        x += w;
      }
      return;
    }
    const to = at + textWidth(line[i + 1]?.t.trimEnd() ?? '');
    const named = NAMED_KEYS[seg.t];
    areas.push({ from, to, input: named ? '' : seg.t, key: named ?? {} });
  });
  return areas;
}

function keyLine(
  zoom: boolean,
  canStop: boolean,
  width: number,
  hiddenCount = 0,
  selectedHidden = false,
  setup = false,
  tools = false,
  help = false,
  first = false,
  acts: readonly { key: string; label: string }[] = [],
): Line {
  let hints = help
    ? helpHints(setup)
    : first
      ? firstHints(setup)
      : keyHints(zoom, canStop, hiddenCount, selectedHidden, setup, tools, acts);
  // The last hint's two spaces may fall off the end.
  const tooWide = (): boolean =>
    hints.reduce((n, h) => n + textWidth(h.key) + textWidth(h.label) + 3, -2) > width;
  const drop = (keys: string[]): void => {
    for (const key of keys) if (tooWide()) hints = hints.filter((h) => h.key !== key);
  };
  drop(DROPPED_KEYS);
  if (tooWide()) {
    hints = hints.map((h) => (h.label === 'full size' ? { ...h, label: 'open' } : h));
  }
  drop(DROPPED_LAST);
  const one = (h: { key: string; label: string }): Line => [
    { t: h.key, tone: 'accent', bold: true },
    { t: ` ${h.label}  `, tone: 'muted' },
  ];
  const left = hints.filter((h) => h.right !== true).flatMap(one);
  const right = hints.filter((h) => h.right === true).flatMap(one);
  let gap = width - lineWidth(left) - lineWidth(right);
  if (gap < 1) {
    const last = right.at(-1)!;
    right[right.length - 1] = { ...last, t: last.t.trimEnd() };
    gap = Math.max(0, width - lineWidth(left) - lineWidth(right));
  }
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
    const lead = takeCols(indent.replace(/\t/g, '  '), Math.max(0, width - 10));
    if (body === '') return [[{ t: '' }]];
    return wrapText(body, Math.max(10, width - textWidth(lead)), {
      tone,
      indent: '  ',
      first: lead === '' ? [] : [{ t: lead }],
    });
  });
}

/** Every count of tool uses starts closed. */
const ALL_CLOSED = { all: false, but: new Set<number>() };
/** How often a running agent's log is looked at for more. */
const CHAT_POLL_MS = 500;
/** What a watch says while it is being read (P43). */
const READING = 'Reading…';
/** How long a selection rests before its terminal or log is read, so holding the arrows stays instant. */
const READ_DELAY_MS = 120;

interface LiveBody {
  /** Plain lines, or ANSI strings from the terminal's screen. */
  rows: (Line | string)[];
  /** Lines taller than the pane, scrolled with PgUp/PgDn from their top or their end (P43). */
  scroll?: { lines: Line[]; anchor: 'top' | 'bottom'; groups?: (number | undefined)[] };
  foot: Line;
  head: Line[];
  /** How many of the head's lines are a brief that a click shows whole, or two lines of it. */
  brief?: number;
}

/** What a side was drawn from, kept while something in it is selected (P64). */
type SideView =
  | { kind: 'tree'; data: TreeData; treeRows: Row[]; layout: TreeLayout }
  | { kind: 'item'; body: LiveBody }
  | { kind: 'help' };

const blank = (width: number): Line => [{ t: ' '.repeat(width) }];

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
  // What is selected with the mouse, and what was said when it was copied (P64).
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const [copied, setCopied] = useState<string | undefined>(undefined);
  const sides = useRef<Side<SideView>[]>([]);
  const clickAt = useRef<(x: number, y: number) => (() => void) | undefined>(() => undefined);
  const copyWith = useRef(props.copy);
  copyWith.current = props.copy;
  const [marking] = useState(
    () =>
      new Selection<SideView>({
        sides: () => sides.current,
        click: (x, y) => clickAt.current(x, y),
        copy: (text) => {
          const { mark } = marking;
          void copyWith.current?.(text).then(
            // Said only while it is still selected.
            (how) => marking.mark === mark && setCopied(copiedText(text, how)),
            () => undefined,
          );
        },
        changed: () => {
          setCopied(undefined);
          redraw();
        },
      }),
  );
  useEffect(() => () => marking.stop(), [marking]);
  // Another size wraps the lines anew: what was selected is elsewhere.
  useEffect(() => void marking.clear(), [marking, columns, screenRows]);
  const held = marking.mark?.view;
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
  // A long brief shows whole after a click on it.
  const [briefOpen, setBriefOpen] = useState(false);
  const [confirm, setConfirm] = useState<Asked | undefined>(undefined);
  // The keys of a job (P93): what the last one said, its files, its diff, and the list to open from.
  const [said, setSaid] = useState<({ id: string } & ActResult) | undefined>(undefined);
  const [files, setFiles] = useState<{ key: string; files: JobFile[] } | undefined>(undefined);
  const [shownDiff, setShownDiff] = useState<{ id: string; lines: string[] } | undefined>(
    undefined,
  );
  const [pick, setPick] = useState<number | undefined>(undefined);
  const acting = useRef(false);
  const [help, setHelp] = useState(false);
  // How far the help is scrolled, how far it can be, and a page of it.
  const [helpTop, setHelpTop] = useState(0);
  const helpEnd = useRef({ most: 0, page: 1 });
  // The Setup screen is open: this one rests behind it, and comes back as it was left.
  const [inSetup, setInSetup] = useState(false);
  // The row Setup opens on, and whether Work has the button that leads to Suggest flows (P68).
  const [setupPick, setSetupPick] = useState<string | undefined>(undefined);
  const [suggest, setSuggest] = useState(false);
  // Where the header's Setup button and its count of what waits were last drawn, for clicks.
  const setupButton = useRef<Pick<Header, 'button' | 'suggest' | 'waits'>>({});
  // How many pages of older roots the tree shows besides the first (P45), per UI session.
  const [pages, setPages] = useState(0);
  const [note, setNote] = useState<string | undefined>(undefined);
  const [watched, setWatched] = useState<{ key: string; run: string; watch: Watch } | undefined>(
    undefined,
  );
  // Which counts of tool uses are open: all or none, but for the ones clicked.
  const [opened, setOpened] = useState<{ all: boolean; but: ReadonlySet<number> }>(ALL_CLOSED);
  const [chatVersion, setChatVersion] = useState(0);
  const [top, setTop] = useState(0);
  const [now, setNow] = useState(new Date());
  // Whether the background helper runs (the header says so when it doesn't), and the timeline of the
  // selected item, read when it is selected (P41 points 5 to 7).
  const [daemon, setDaemon] = useState<boolean | undefined>(undefined);
  // Whether everything is stopped (`stop --all`), which the header says too.
  const [stopped, setStopped] = useState(false);
  // Whether a stopped helper keeps anything waiting, and what is ready here (the first screen).
  const [needed, setNeeded] = useState<boolean | undefined>(undefined);
  const [ready, setReady] = useState<ReadyHere | undefined>(undefined);
  // A newer antctl on npm, shown muted in the header (P53).
  const [update, setUpdate] = useState<string | undefined>(undefined);
  const [detail, setDetail] = useState<Timeline | undefined>(undefined);
  // How far the right side is scrolled from where it starts (its top, or the end of a log), and the
  // bounds that hold for what it shows now.
  const [scroll, setScroll] = useState(0);
  // The end last drawn, so a view scrolled up stays on its lines when more are printed below; `keep`
  // holds it also at the end, for a count opened there.
  const end = useRef({ most: 0, keep: false });
  // Where the counts, the yes or no of Stop and the keys of the bar were last drawn, for clicks.
  const drawn = useRef<{
    y: number;
    groups: (number | undefined)[];
    foot: string;
    keys: KeyArea[];
    brief: number;
  }>({
    y: 0,
    groups: [],
    foot: '',
    keys: [],
    brief: 0,
  });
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
    const fresh = allRows(data)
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
        void source.daemon?.().then(
          async (runs) => {
            // Looked at only while the helper is off.
            if (!runs) setNeeded(await source.helperNeeded?.().catch(() => undefined));
            setDaemon(runs);
          },
          () => undefined,
        );
        if (next.nodes.length === 0) void source.ready?.().then(setReady, () => undefined);
        void source.stopped?.().then(setStopped, () => undefined);
        void source.update?.().then(setUpdate, () => undefined);
        void source.suggestOpen?.().then(setSuggest, () => undefined);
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
  const runKey = node ? `${node.id}|${node.run ?? ''}` : '';
  const watchKey = node ? `${runKey}|${node.state}` : '';
  const followed = useRef('');
  useEffect(() => {
    if (inSetup) {
      source.screen.follow(undefined);
      followed.current = '';
      return;
    }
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
          setWatched({ key: watchKey, run: runKey, watch: next });
          source.screen.follow(next.kind === 'terminal' ? next.target : undefined);
          followed.current = watchKey;
        },
        (error: unknown) => {
          if (!current) return;
          source.screen.follow(undefined);
          setWatched({
            key: watchKey,
            run: runKey,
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
  }, [watchKey, data?.now, inSetup]);
  // A chat stays on screen while it is read again because its run ended.
  const watch: Watch =
    watched !== undefined &&
    (watched.key === watchKey ||
      (watched.run === runKey && watched.watch.kind === 'log' && watched.watch.chat !== undefined))
      ? watched.watch
      : { kind: 'none', why: READING };
  const chatLog = watch.kind === 'log' ? watch.chat : undefined;
  const running = node !== undefined && isLive(node);
  // A running agent's chat follows its log: only what was added is read.
  useEffect(() => {
    if (chatLog === undefined || inSetup || !running) return;
    let current = true;
    const timer = setInterval(() => {
      void chatLog.poll().then(
        (more) => {
          if (current && more) setChatVersion((v) => v + 1);
        },
        () => undefined,
      );
    }, CHAT_POLL_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [chatLog, inSetup, running]);
  const sideW = g.live.w - (!zoom && !g.stacked ? 1 : 0);
  const chat = useMemo(
    () =>
      chatLog && chatLines(chatLog.chat.items, (id) => opened.all !== opened.but.has(id), sideW),
    [chatLog, chatLog?.version, chatVersion, opened, sideW],
  );
  const hasTools = chat?.groups.some((id) => id !== undefined) === true;

  // The detail of the selected item (inputs, answers, questions), read lazily and, like the
  // terminal, after the selection rests (P41 point 7, P43).
  const timelineId = node === undefined ? '' : node.id;
  useEffect(() => {
    setScroll(0);
    setBriefOpen(false);
    setOpened(ALL_CLOSED);
    end.current = { most: 0, keep: false };
  }, [sel]);
  useEffect(() => {
    if (inSetup) return;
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
  }, [timelineId, data?.now, source, inSetup]);

  // The files of a job that has ended, for `v` and `o`: read after the selection rests, like the rest.
  const filesKey = node && !isLive(node) && node.run !== null ? rowKey(node) : '';
  const runFiles = node?.kind === 'flow-run' && !isLive(node) ? rowKey(node) : filesKey;
  useEffect(() => {
    setShownDiff(undefined);
    setPick(undefined);
    setSaid(undefined);
  }, [sel]);
  // `is queued` holds only until it runs again.
  useEffect(() => setSaid(undefined), [node?.run]);
  useEffect(() => {
    if (inSetup || runFiles === '' || node === undefined || !source.files) return;
    let current = true;
    const timer = setTimeout(() => {
      void source.files!(node).then(
        (next) => current && setFiles({ key: runFiles, files: next }),
        () => current && setFiles(undefined),
      );
    }, READ_DELAY_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [runFiles, source, inSetup]);
  const jobFiles = files !== undefined && files.key === runFiles ? files.files : NO_FILES;
  const can = node === undefined ? [] : actsOf(node, jobFiles, source, shownDiff !== undefined);

  // The file a `cmd` step's output is in, read once and again when the step's state changes: the
  // one kept for it, else its output that is a file. A held run shows what its step printed.
  const stuck = node && data && isHeld(node) ? lastStep(data, node) : undefined;
  const printer =
    node?.flow?.command != null ? node : stuck?.flow?.command != null ? stuck : undefined;
  const outFile = printer?.flow?.outputFile ?? null;
  const outPath = printer?.path ?? '';
  const outState = printer?.state;
  const cmdId = printer?.id ?? '';
  useEffect(() => {
    if (inSetup) return;
    if (cmdId === '' || printer === undefined || outState === 'working') {
      setOutput(undefined);
      return;
    }
    let current = true;
    const read = async (): Promise<string | undefined> => {
      const kept = await source.keptOutput?.(printer).catch(() => undefined);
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
  }, [cmdId, outFile, outPath, outState, source, inSetup]);

  // A running `cmd` step's output so far, read at once and then every second, from its own file.
  // The last text stays when the step ends, until its whole output is read.
  const runningCmd = node?.flow?.command != null && node.state === 'working' ? node.id : '';
  useEffect(() => {
    setPrinting(undefined);
  }, [sel]);
  useEffect(() => {
    if (inSetup) return;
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
  }, [runningCmd, source, inSetup]);

  // Keeps the selection in the tree window and off a row that went (a folded branch).
  // A tree scrolled with the wheel stays where it is until the selection moves.
  // While something in the tree is selected, it stays as it was (P64).
  const heldTree = held?.kind === 'tree' ? held : undefined;
  const shownRows = heldTree?.treeRows ?? treeRows;
  const shownLayout = heldTree?.layout ?? layout;
  const allTreeLines = useMemo(() => shownLayout?.lines.flat() ?? [], [shownLayout]);
  const heights = shownLayout?.heights ?? [];
  const holds = held !== undefined;
  const shownSel = useRef(sel);
  useEffect(() => {
    if (!data || holds) return;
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
  }, [data, treeRows, sel, g.tree.h, layout, holds]);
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

  const scrollHelp = useCallback(
    (by: number) =>
      setHelpTop((t) => {
        const { most } = helpEnd.current;
        return Math.max(0, Math.min(most, Math.min(t, most) + by));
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
  /** Opens or closes one count; the line clicked stays where it is. */
  const toggleTools = useCallback((id: number) => {
    end.current.keep = true;
    setOpened((o) => {
      const but = new Set(o.but);
      if (!but.delete(id)) but.add(id);
      return { ...o, but };
    });
  }, []);
  const askStop = useCallback(() => {
    const on = data?.nodes.find((n) => n.id === sel && n.kept);
    if (on) {
      const goal = on.kept?.goal ? ` --goal ${shortId(on.kept.goal)}` : '';
      setNote(
        `Let it rest: ${COMMAND} sleep ${on.agent}${goal} · end it: ${COMMAND} off ${on.agent}${goal}`,
      );
    } else if (data && stopScope(data, sel)) setConfirm({ act: 'stop', id: sel });
    else if (
      treeRows.find((r) => r.id === sel)?.group ||
      treeRows.find((r) => r.id === sel)?.flowGroup
    ) {
      setNote('Stop works on an agent or a flow run, not on a group: pick one under it.');
    }
  }, [data, sel, treeRows]);
  const doStop = useCallback(() => {
    const id = confirm?.id;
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

  /** Merges, retries or drops the job asked about, and says what came of it on its right side. */
  const doAct = useCallback(
    (what: Act, id: string) => {
      setConfirm(undefined);
      const row = data?.nodes.find((n) => n.id === id);
      if (!row || !source.act || acting.current) return;
      acting.current = true;
      setNote(`${ACT_WORDS[what].doing}…`);
      const task = what === 'merge' ? (row.merge ?? id) : id;
      void source
        .act(what, task)
        .catch((error: unknown): ActResult => {
          return { ok: false, lines: [error instanceof Error ? error.message : String(error)] };
        })
        .then((done) => {
          acting.current = false;
          setNote(undefined);
          setSaid({ id, ...done });
          void readAgain();
        });
    },
    [data, source, readAgain],
  );
  const openAt = useCallback(
    (at: number) => {
      const file = jobFiles[at];
      setPick(undefined);
      if (!file || !source.openFile) return;
      if (file.at === undefined) {
        return setNote(`${file.name} isn't on the disk; v shows what changed`);
      }
      setNote(`Opening ${file.name}…`);
      void source
        .openFile(file.at)
        .then(setNote, (error: unknown) =>
          setNote(error instanceof Error ? error.message : String(error)),
        );
    },
    [jobFiles, source],
  );
  const showDiff = useCallback(() => {
    if (shownDiff !== undefined) return setShownDiff(undefined);
    if (!source.diff || node === undefined) return;
    const { id } = node;
    setPick(undefined);
    setScroll(0);
    setShownDiff({ id, lines: ['Reading what changed…'] });
    void source.diff(id).then(
      ({ lines }) =>
        setShownDiff((now) =>
          now?.id === id ? { id, lines: lines.length > 0 ? lines : ['Nothing changed.'] } : now,
        ),
      () => setShownDiff(undefined),
    );
  }, [shownDiff, source, node]);

  const openSetup = useCallback((pick?: string) => {
    setHelp(false);
    setSetupPick(pick);
    setInSetup(true);
  }, []);
  const backToWork = useCallback(() => setInSetup(false), []);
  // Back to Work, on the next row that waits for you; when nothing waits any more, just back.
  const toWaiting = useCallback(
    (from?: string) => {
      setInSetup(false);
      const jump = data && nextWaiting(data, folded, hide, showHidden, pages, from ?? sel);
      if (!jump) return;
      setZoom(false);
      setHelp(false);
      // What is opened here must not fold again as a row seen for the first time.
      jump.opened.forEach((id) => seenFold.current.add(id));
      setFolded(jump.folded);
      setShowHidden(jump.showHidden);
      setPages(jump.pages);
      // Brought into view also when it was selected already.
      shownSel.current = '';
      select(jump.select);
    },
    [data, folded, hide, showHidden, pages, sel, select],
  );
  const facts = useMemo(() => (data ? headerFacts(data) : undefined), [data]);
  // Nothing has run in this folder yet: the first screen stands where the tree would.
  const fresh = data?.nodes.length === 0;

  /** A key pressed, or clicked in the key bar. */
  const press = (input: string, key: Partial<Key>): void => {
    if (key.ctrl && input === 'c') return exit();
    if (confirm !== undefined) {
      if (input === 'y') {
        return confirm.act === 'stop' ? doStop() : doAct(confirm.act, confirm.id);
      }
      if (input === 'n' || key.escape) return setConfirm(undefined);
      return;
    }
    if (key.tab && source.setup && data) return openSetup();
    if (help) {
      const { page } = helpEnd.current;
      if (key.escape || input === '?' || input === 'q') setHelp(false);
      else if (key.upArrow) scrollHelp(-1);
      else if (key.downArrow) scrollHelp(1);
      else if (key.pageUp || input === '[') scrollHelp(-page);
      else if (key.pageDown || input === ']') scrollHelp(page);
      else if (key.home || input === 'g') scrollHelp(-Infinity);
      else if (key.end || input === 'G') scrollHelp(Infinity);
      return;
    }
    // The first screen has nothing to pick: only Setup, the help and closing.
    if (fresh && !['?', 'q', 'f'].includes(input)) return;
    if (pick !== undefined) {
      // The list of files is open: the arrows move in it, enter opens, anything else closes it.
      if (key.downArrow) return setPick(Math.min(jobFiles.length - 1, pick + 1));
      if (key.upArrow) return setPick(Math.max(0, pick - 1));
      if (key.return) return openAt(pick);
      setPick(undefined);
      if (key.escape || input === 'o') return;
    }
    if (key.escape && shownDiff !== undefined) return setShownDiff(undefined);
    if (key.downArrow) return select(moveSelect(treeRows, sel, 1));
    if (key.upArrow) return select(moveSelect(treeRows, sel, -1));
    // P45: PgUp and PgDn page the tree (the full-size view, once opened); [ and ] scroll the right side.
    if (key.pageUp || key.pageDown) {
      if (zoom) return scrollSide((key.pageUp ? -1 : 1) * bounds.current.page);
      return select(pageSelect(treeRows, heights, sel, g.tree.h, key.pageDown === true));
    }
    if (input === '[') return scrollSide(-bounds.current.page);
    if (input === ']') return scrollSide(bounds.current.page);
    if (key.home || input === 'g') return select(edgeSelect(treeRows, false));
    if (key.end || input === 'G') return select(edgeSelect(treeRows, true));
    if (key.rightArrow && treeRows.find((r) => r.id === sel)?.pager) return showMore();
    if (key.leftArrow || key.rightArrow) {
      const next = foldKey(treeRows, folded, sel, key.rightArrow === true);
      setFolded(next.folded);
      return select(next.select);
    }
    if (key.return) {
      if (treeRows.find((r) => r.id === sel)?.pager) return showMore();
      // A group row has nothing to show full size.
      const at = treeRows.find((r) => r.id === sel);
      if (at?.group || at?.flowGroup)
        return setNote('Pick an agent or a step to see it full size.');
      // A run has nothing to show full size: its whole view is on the right already.
      if (at?.node?.kind === 'flow-run') return;
      return setZoom((z) => !z);
    }
    if (key.escape) return setZoom(false);
    if (input === 's') return askStop();
    if (can.some((one) => one.key === input)) {
      if (input === 'v') return showDiff();
      if (input === 'o') return jobFiles.length === 1 ? openAt(0) : setPick(0);
      const what = (Object.keys(ACT_WORDS) as Act[]).find((one) => ACT_WORDS[one].key === input);
      setNote(undefined);
      return what && setConfirm({ act: what, id: sel });
    }
    if (input === 'w') return toWaiting();
    if (input === 't' && hasTools) return setOpened((o) => ({ all: !o.all, but: new Set() }));
    if (input === 'x') return toggleHide();
    if (input === 'X') return setShowHidden((v) => !v);
    if (input === 'f' && source.setup && data) return openSetup(SUGGEST);
    if (input === '?') {
      setHelpTop(0);
      return setHelp(true);
    }
    if (input === 'q') return exit();
  };
  // With text selected, `ctrl+c` copies it and `esc` only lets go of it; other keys do both (P64).
  const typed = (input: string, key: Partial<Key>): void => {
    if (marking.mark) {
      if (key.ctrl && input === 'c') return void marking.copy();
      marking.clear();
      if (key.escape) return;
    }
    press(input, key);
  };
  useInput(typed, { isActive: !inSetup });

  // The mouse: a click on a row selects it, on a group or an arrow folds it; on Stop asks to stop; the
  // wheel scrolls the tree or the right side, whichever is under it. A drag selects text (P64), so a
  // click is what the button went down on, done when it goes up in the same place.
  const live = useRef({
    g,
    treeRows: shownRows,
    top,
    sel,
    zoom,
    data,
    scrollTree,
    heights,
    scrollSide,
    showMore,
    askStop,
    confirm,
    help,
    inSetup,
    press,
    toWaiting,
    layout: shownLayout,
    pick,
    openAt,
  });
  live.current = {
    pick,
    openAt,
    toWaiting,
    layout: shownLayout,
    g,
    treeRows: shownRows,
    top,
    sel,
    zoom,
    data,
    scrollTree,
    heights,
    scrollSide,
    showMore,
    askStop,
    confirm,
    help,
    inSetup,
    press,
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
    clickAt.current = (x, y) => {
      const c = live.current;
      // The header's Setup button, on the first line; the mouse counts columns from 1.
      if (y === 1) {
        const { button, suggest: other, waits } = setupButton.current;
        const on = (area: Header['button']): boolean =>
          area !== undefined && c.confirm === undefined && x > area.from && x <= area.to;
        if (on(waits)) return () => live.current.toWaiting();
        if (on(other)) return () => openSetup(SUGGEST);
        return on(button) ? () => openSetup() : undefined;
      }
      if (y === c.g.live.y + c.g.live.h) {
        // The key bar, the last line: a click presses the key.
        const area = drawn.current.keys.find((one) => x > one.from && x <= one.to);
        return area && (() => live.current.press(area.input, area.key));
      }
      if (c.data?.nodes.length === 0) return undefined;
      if (!c.zoom && x >= c.g.tree.x && x < c.g.tree.x + c.g.tree.w) {
        const at = y - c.g.tree.y;
        if (at >= 0 && at < c.g.tree.h) {
          // A row may take two lines: the lines map to their row by the rows' heights.
          const found = rowAtLine(c.heights, c.top, at);
          const row = found === undefined ? undefined : c.treeRows[found];
          if (row?.section === 'hidden') return () => setShowHidden((v) => !v);
          if (row?.pager) return () => live.current.showMore();
          if (!row || row.note !== undefined) return undefined;
          // `2 wait for you` on a session's second line goes there too.
          const before = c.heights.slice(c.top, found).reduce((n, h) => n + h, 0);
          const second = row.root && at - before === 1 ? c.layout?.lines[found!]?.[1] : undefined;
          let col = c.g.tree.x;
          for (const seg of second ?? []) {
            const w = textWidth(seg.t);
            if (seg.tone === 'wait' && x >= col && x < col + w) {
              return () => live.current.toWaiting(row.id);
            }
            col += w;
          }
          const arrow = c.g.tree.x + arrowCol(row);
          const folds =
            row.group || row.flowGroup || (row.kids > 0 && x >= arrow && x <= arrow + 1);
          return () => {
            if (folds) toggleFold(row.id);
            select(row.id);
          };
        }
      }
      // The footer's Stop sits at the right of the terminal's last line.
      const footY = c.g.live.y + c.g.live.h - 1;
      if (y === footY && c.confirm !== undefined) {
        const from = c.g.live.x + (c.zoom || c.g.stacked ? 0 : 1);
        const { foot } = drawn.current;
        const on = (word: string): boolean => {
          const at = foot.lastIndexOf(word);
          if (at < 0) return false;
          const col = textWidth(foot.slice(0, at));
          return x >= from + col && x < from + col + textWidth(word);
        };
        const [yes, no] = answersTo(c.confirm.act);
        if (on(yes)) return () => live.current.press('y', {});
        if (on(no)) return () => live.current.press('n', {});
        return undefined;
      }
      // Under the help there is no Stop to click, and its question wouldn't show.
      if (c.help) return undefined;
      const onBrief = y >= c.g.live.y && y < c.g.live.y + drawn.current.brief && x >= c.g.live.x;
      if (onBrief) return () => setBriefOpen((open) => !open);
      if (y === footY && x >= c.g.live.x + c.g.live.w - 12) return () => live.current.askStop();
      const group = x >= c.g.live.x ? drawn.current.groups[y - drawn.current.y] : undefined;
      if (group === undefined) return undefined;
      return () =>
        live.current.pick === undefined ? toggleTools(group) : live.current.openAt(group);
    };
    const handle = (event: TerminalEvent): void => {
      if (event.kind !== 'mouse') return;
      const { x, y, button } = event.event;
      const c = live.current;
      if (!isWheel(button)) return marking.handle(event.event);
      if (c.zoom && !c.help) return;
      const by = button === 'wheelDown' ? 3 : -3;
      const onSide = c.g.stacked ? y >= c.g.live.y : x > c.g.tree.w;
      if (c.data?.nodes.length === 0) {
        if (c.help) scrollHelp(by);
      } else if (onSide && c.help) scrollHelp(by);
      else if (onSide) c.scrollSide(by);
      else c.scrollTree(by);
    };
    return mouse.on((event) => {
      // Looked at now, not later: the click that leaves Setup must not also act here.
      if (!live.current.inSetup) queueMicrotask(() => handle(event));
    });
  }, [props.mouse, marking, select, toggleFold, toggleTools, openSetup, scrollHelp]);

  if (inSetup && source.setup && data && facts) {
    return (
      <Setup
        setup={source.setup}
        name={data.project ?? folderName(props.folder)}
        facts={facts}
        depth={depth}
        mouse={props.mouse}
        copy={props.copy}
        pick={setupPick}
        refreshMs={props.refreshMs}
        onWork={backToWork}
        onWaiting={() => toWaiting()}
      />
    );
  }

  if (columns < 60 || screenRows < 12) {
    return <Text>Make this window bigger (at least 60 × 12) to see the agents.</Text>;
  }
  if (!data) {
    return (
      <Box flexDirection="column">
        <Lines
          lines={[headerLine(undefined, props.folder, now, columns, undefined).line]}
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

  const header = headerLine(
    data,
    props.folder,
    now,
    columns,
    daemon,
    update,
    source.setup !== undefined,
    suggest,
    stopped,
    needed === false,
  );
  setupButton.current = header;
  const stop = stopScope(data, sel);
  /** Line `row` of a side, with what is selected of it marked. */
  const marked = <T extends Line | string>(line: T, side: string, row: number): T =>
    marking.mark?.side === side ? (markedLine(line, row, marking.mark) as T) : line;
  if (fresh) {
    // The first screen, or the help over it, on the whole width.
    const h = screenRows - 2;
    const text = help ? helpLines(columns) : firstScreen(ready, columns, h);
    // The help keeps its last line for how to close it.
    const room = help ? h - 1 : h;
    helpEnd.current = { most: Math.max(0, text.length - room), page: Math.max(1, room - 1) };
    const from = help ? Math.min(helpTop, helpEnd.current.most) : 0;
    const shownText = fill(
      text
        .slice(from, from + room)
        .map((line, i) => fitLine(marked(line, 'first', from + i), columns)),
      room,
      blank(columns),
    );
    if (help) {
      const more =
        from < helpEnd.current.most ? 'more below: ↓ · ' : from > 0 ? 'more above: ↑ · ' : '';
      shownText.push(
        fitLine([{ t: copied ?? `${more}esc or ? closes this help`, tone: 'muted' }], columns),
      );
    }
    const keys = keyLine(
      false,
      false,
      columns,
      0,
      false,
      source.setup !== undefined,
      false,
      help,
      true,
    );
    drawn.current = { y: 2, groups: [], foot: '', keys: keyAreas(keys, columns), brief: 0 };
    sides.current = [
      {
        ...{ id: 'first', x: 1, y: 2, w: columns, h: room },
        lines: text,
        from,
        view: { kind: 'help' as const },
        ...(help ? { scroll: scrollHelp } : {}),
      },
    ];
    return (
      <Box flexDirection="column" width={columns} height={screenRows}>
        <Lines lines={[header.line, ...shownText, keys]} depth={depth} />
      </Box>
    );
  }

  const treeFrom = heights.slice(0, top).reduce((n, h) => n + h, 0);
  const body = zoom ? undefined : (
    <Box flexDirection="column" width={g.tree.w}>
      <Lines
        lines={[
          titleLine('Tree', '', g.tree.w),
          ...fill(
            treeLines(
              heldTree?.data ?? data,
              shownRows,
              sel,
              g.tree.w,
              g.tree.h,
              top,
              shownLayout,
            ).map((line, i) => marked(line, 'tree', treeFrom + i)),
            g.tree.h,
            blank(g.tree.w),
          ),
        ]}
        depth={depth}
      />
    </Box>
  );

  const padLeft1 = !zoom && !g.stacked;
  const liveW = sideW;
  const liveBody = liveOf({
    data,
    node,
    row: treeRows.find((r) => r.id === sel),
    sel,
    watch,
    chat,
    scrolledUp: scroll < 0,
    screen: source.screen,
    screenView: screen.view,
    confirm,
    stop,
    note: copied ?? note,
    output: output !== undefined && output.id === cmdId ? output.text : undefined,
    reading:
      (outFile !== null || source.keptOutput !== undefined) &&
      (output === undefined || output.id !== cmdId),
    briefOpen,
    printing: printing !== undefined && printing.id === node?.id ? printing.text : undefined,
    now: now.toISOString(),
    detail,
    width: liveW,
    height: g.live.h,
    depth,
    said: said?.id === node?.id ? said : undefined,
    diff: shownDiff?.id === node?.id ? shownDiff?.lines : undefined,
    files: jobFiles,
    pick,
  });

  // The right side is the selected item itself (P43); Enter shows it full size. What is taller than
  // the pane scrolls from its top (a run, a question), or from its end (a log).
  // With something selected in it, it stays as it was; its last line goes on (P64).
  const itemBody = held?.kind === 'item' ? held.body : liveBody;
  const room = Math.max(1, g.live.h - itemBody.head.length - 1);
  let rows: (Line | string)[] = itemBody.rows;
  let bodyFrom = 0;
  let shownGroups: (number | undefined)[] = [];
  // A page keeps one line of the last one in view.
  const page = Math.max(1, room - 1);
  if (itemBody.scroll !== undefined) {
    const { lines, groups, anchor } = itemBody.scroll;
    const most = Math.max(0, lines.length - room);
    const base = anchor === 'bottom' ? most : 0;
    let by = scroll;
    if (anchor === 'bottom') {
      // Scrolled up, the lines in view stay when the end moves away; at the end it is followed.
      if (most !== end.current.most && (scroll < 0 || end.current.keep)) {
        by = Math.max(-most, Math.min(0, scroll - (most - end.current.most)));
      }
      end.current = { most, keep: false };
    }
    if (by !== scroll) setScroll(by);
    bounds.current = { min: -base, max: most - base, page };
    const from = Math.max(0, Math.min(most, base + by));
    bodyFrom = from;
    rows = fill(
      lines
        .slice(from, from + room)
        .map((line, i) => fitLine(marked(line, 'body', from + i), liveW)),
      room,
      blank(liveW),
    );
    shownGroups = groups?.slice(from, from + room) ?? [];
  } else {
    bounds.current = { min: 0, max: 0, page };
    rows = fill(
      rows.map((line, i) => marked(line, 'body', i)),
      room,
      blank(liveW),
    );
  }
  const head = itemBody.head.map((line, i) => marked(line, 'head', i));
  const shown: (Line | string)[] = [...head, ...rows, liveBody.foot];
  // The help scrolls over its last line, which says how to close it and whether there is more.
  const helpText = help ? helpLines(liveW) : undefined;
  const helpRoom = Math.max(1, g.live.h - 1);
  let helpFrom = 0;
  let overlay: Line[] | undefined;
  if (helpText) {
    const most = Math.max(0, helpText.length - helpRoom);
    helpEnd.current = { most, page: Math.max(1, helpRoom - 1) };
    helpFrom = Math.min(helpTop, most);
    const more = helpFrom < most ? 'more below: ↓ · ' : most > 0 ? 'more above: ↑ · ' : '';
    overlay = [
      ...fill(
        helpText
          .slice(helpFrom, helpFrom + helpRoom)
          .map((line, i) => fitLine(marked(line, 'help', helpFrom + i), liveW)),
        helpRoom,
        blank(liveW),
      ),
      fitLine([{ t: copied ?? `${more}esc or ? closes this help`, tone: 'muted' }], liveW),
    ];
  }
  // Where text can be selected: each side, the lines at the top of the right one apart.
  const item = { x: g.live.x + (padLeft1 ? 1 : 0), w: liveW };
  const itemView = { kind: 'item' as const, body: itemBody };
  const bodyY = g.live.y + itemBody.head.length;
  sides.current = [
    ...(zoom || !shownLayout
      ? []
      : [
          {
            ...{ id: 'tree', x: g.tree.x, y: g.tree.y, w: g.tree.w, h: g.tree.h },
            lines: allTreeLines,
            from: treeFrom,
            view: {
              kind: 'tree' as const,
              data: heldTree?.data ?? data,
              treeRows: shownRows,
              layout: shownLayout,
            },
            columns: true,
            scroll: scrollTree,
          },
        ]),
    ...(helpText
      ? [
          {
            ...{ id: 'help', ...item, y: g.live.y, h: helpRoom },
            lines: helpText,
            from: helpFrom,
            view: { kind: 'help' as const },
            scroll: scrollHelp,
          },
        ]
      : [
          {
            ...{ id: 'head', ...item, y: g.live.y, h: itemBody.head.length },
            lines: itemBody.head,
            from: 0,
            view: itemView,
          },
          {
            ...{ id: 'body', ...item, y: bodyY, h: room },
            lines: itemBody.scroll?.lines ?? itemBody.rows,
            from: bodyFrom,
            view: itemView,
            ...(itemBody.scroll ? { scroll: scrollSide } : {}),
          },
        ]),
  ];
  const keys = keyLine(
    zoom,
    stop !== undefined,
    columns,
    hiddenTops,
    treeRows.find((r) => r.id === sel)?.hidden === true,
    source.setup !== undefined,
    hasTools,
    help,
    false,
    can,
  );
  drawn.current = {
    y: bodyY,
    groups: overlay ? [] : shownGroups,
    foot: overlay ? '' : liveBody.foot.map((seg) => seg.t).join(''),
    keys: keyAreas(keys, columns),
    brief: overlay ? 0 : (itemBody.brief ?? 0),
  };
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
      <Lines lines={[header.line]} depth={depth} />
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
      <Lines lines={[keys]} depth={depth} />
    </Box>
  );
}

/** Every line of the help, wrapped to `width`: what the UI is, each state's icon, each key. */
function helpLines(width: number): Line[] {
  const item = (first: Line, text: string, tone?: Tone): Line[] =>
    wrapText(text, Math.max(10, width - lineWidth(first)), { first, tone });
  return [
    [{ t: 'antctl UI', tone: 'accent', bold: true }],
    ...wrapText(
      'It shows who is working under your sessions, what each agent is doing, and what has happened. You talk to agents through your sessions; here you watch, and finish what a job left: merge it, look at it, open its files, try it again or drop it.',
      width,
      { tone: 'text' },
    ),
    [{ t: ' ' }],
    ...STATE_WORDS.flatMap(({ icon, word, tone, means }) =>
      item(
        [
          { t: `${icon} `, tone, bold: tone === 'wait' },
          { t: pad(word, STATE_W), tone },
        ],
        means,
        'muted',
      ),
    ),
    ...item(
      [{ t: '◆ ◇  ', tone: 'muted' }],
      'a session: open (◆, green) or closed (◇); the one this UI was opened from is bold',
      'muted',
    ),
    [{ t: ' ' }],
    ...HELP_LINES.flatMap(([key, what]) =>
      item([{ t: pad(key, 10), tone: 'accent', bold: true }], what),
    ),
    [{ t: ' ' }],
    ...wrapText(
      'An agent with a question asks the one that started it. What nobody above can answer reaches the session its work came from.',
      width,
      { tone: 'muted' },
    ),
  ];
}

/** What waits for a yes or a no, and about which row. */
interface Asked {
  act: 'stop' | Act;
  id: string;
}

/** The keys that change a job: each runs the command of that name. */
const ACT_WORDS: Record<
  Act,
  { key: string; label: string; ask: string; doing: string; yes: string; no: string }
> = {
  merge: {
    key: 'm',
    label: 'merge',
    ask: 'Put its change in your folder',
    doing: 'Merging',
    yes: 'y Merge',
    no: 'n Not now',
  },
  retry: {
    key: 'r',
    label: 'retry',
    ask: 'Start it again with the same model',
    doing: 'Starting it again',
    yes: 'y Retry',
    no: 'n Not now',
  },
  drop: {
    key: 'd',
    label: 'drop',
    ask: 'Drop it for good',
    doing: 'Dropping it',
    yes: 'y Drop',
    no: 'n Keep it',
  },
};

/** The yes and the no of a question, as drawn and clicked. */
const answersTo = (act: Asked['act']): [string, string] =>
  act === 'stop' ? ['y Stop', 'n Keep running'] : [ACT_WORDS[act].yes, ACT_WORDS[act].no];

const NO_FILES: JobFile[] = [];

/** The keys that work on the selected row now, in the order of the bar. */
function actsOf(
  node: TreeNode,
  files: readonly JobFile[],
  source: UiSource,
  diffOpen: boolean,
): { key: string; label: string }[] {
  const key = (act: Act): { key: string; label: string } => ACT_WORDS[act];
  return [
    ...(source.act && node.merge !== undefined ? [key('merge')] : []),
    ...(source.diff && (files.length > 0 || diffOpen)
      ? [{ key: 'v', label: diffOpen ? 'back' : 'diff' }]
      : []),
    ...(source.openFile && files.length > 0 ? [{ key: 'o', label: 'open' }] : []),
    ...(source.act && node.takes?.includes('retry') ? [key('retry')] : []),
    ...(source.act && node.takes?.includes('drop') ? [key('drop')] : []),
  ];
}

/** A diff's lines, each kind in its colour. */
function diffLines(lines: readonly string[], width: number): Line[] {
  return lines.flatMap((text) => {
    const tone: Tone = /^(?:diff |index |--- |\+\+\+ )/.test(text)
      ? 'muted'
      : text.startsWith('@@')
        ? 'accent'
        : text.startsWith('+')
          ? 'ok'
          : text.startsWith('-')
            ? 'bad'
            : 'text';
    return textLines(text, width, tone);
  });
}

/** The files to open one from, the picked one marked. */
function pickLines(files: readonly JobFile[], pick: number, width: number): Line[] {
  return files.map((file, at) =>
    fitLine(
      [
        { t: at === pick ? '› ' : '  ', tone: 'accent', bold: true },
        { t: file.name, bold: at === pick, tone: file.at === undefined ? 'dim' : 'text' },
        ...(file.at === undefined ? [{ t: '  not on the disk', tone: 'dim' as const }] : []),
        ...(file.maybe ? [{ t: '  maybe not by this job', tone: 'muted' as const }] : []),
      ],
      width,
    ),
  );
}

interface LiveArgs {
  data: TreeData;
  node: TreeNode | undefined;
  /** The selected tree row: a group or a root has no node. */
  row: Row | undefined;
  sel: string;
  watch: Watch;
  /** The lines of the watched agent's chat. */
  chat: ChatLines | undefined;
  /** The right side is scrolled up from its end. */
  scrolledUp: boolean;
  screen: UiSource['screen'];
  screenView: ReturnType<UiSource['screen']['get']>['view'];
  confirm: Asked | undefined;
  stop: { node: TreeNode; under: number } | undefined;
  note: string | undefined;
  /** What a `cmd` step's output file holds, once read. */
  output: string | undefined;
  /** True until the selected `cmd` step's files were looked at. */
  reading: boolean;
  /** What a running `cmd` step has printed so far, once read. */
  printing: string | undefined;
  /** The brief shows whole. */
  briefOpen: boolean;
  /** The ticking clock, which is ahead of the tree's between reads. */
  now: string;
  /** What the selected item's timeline read gave (P43): inputs, answers, questions. */
  detail: Timeline | undefined;
  width: number;
  height: number;
  depth: ColorDepth;
  /** What the last key on this job came to. */
  said: ActResult | undefined;
  /** Its diff, while that shows in place of the rest. */
  diff: readonly string[] | undefined;
  files: readonly JobFile[];
  /** The picked one while the list of its files is open. */
  pick: number | undefined;
}

/** Whether selecting the row shows a terminal or log: a model step or an agent, not a run, `you` or `cmd` step. */
function hasTerminal(node: TreeNode): boolean {
  if (node.kind === 'flow-run') return false;
  return node.flow === null || (node.flow.command === null && node.flow.summary === null);
}

/** A label and its value, the value wrapped under itself. */
function kvLines(label: string, value: string, width: number, tone?: Tone): Line[] {
  return wrapText(value, Math.max(10, width - 13), {
    tone,
    first: [{ t: `${pad(label, 12)} `, tone: 'muted' }],
  });
}

/** A question, every line of it behind a `?`. */
const askedLines = (text: string, width: number, tone: Tone): Line[] =>
  wrapText(text, width - 2, { tone, first: [{ t: '? ', tone, deco: true }], next: '? ' });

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
    lines.push(...askedLines(withoutCommand(asked), width, 'wait'));
  }
  if (answers !== null && answers.length > 0) {
    lines.push([
      { t: `${pad('answers', 12)} `, tone: 'muted' },
      { t: answers.join(' · '), tone: 'wait' },
    ]);
  }
  lines.push(whereLine(data, flow.question, flow.told));
  return lines;
}

/** Where to answer, and when the session was told. */
function whereLine(data: TreeData, question: string | null, told: string | null | undefined): Line {
  return [
    { t: answerIn(data, question), tone: 'wait', bold: true },
    ...(told == null
      ? []
      : [{ t: ` · told ${clockText(told, data.now)}`, tone: 'muted' as const }]),
  ];
}

/**
 * A held run: why it waits, the end of what its command printed, what you can say and where. What
 * matters stays in view in a low pane: blank lines and then printed lines give way.
 */
function heldRows(
  data: TreeData,
  node: TreeNode,
  detail: Timeline | undefined,
  output: string | undefined,
  width: number,
  bodyH: number,
): Line[] {
  const flow = node.flow!;
  const step = lastStep(data, node);
  const command = step?.flow?.command != null;
  const reason = heldReason(data, node).replace(/\.$/, '');
  const why = wrapText(`${reason}. The run waits.`, Math.max(10, width - 2), {
    tone: 'wait',
    first: [{ t: '! ', tone: 'wait', bold: true }],
  });
  const text = command ? (output ?? detail?.stepOutput ?? step?.flow?.output ?? '') : '';
  const printed = text
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[A-Za-z]|[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .split('\n')
    .map((one) => one.trimEnd())
    .filter((one) => one !== '');
  const name = step?.flow?.step ?? flow.step;
  const failed = step !== undefined && (step.state === 'failed' || step.flow?.answer === 'error');
  const choice =
    flow.of == null
      ? 'Change the script, try again as it is, or stop the run?'
      : failed && name !== null
        ? `Try ${name} again, go on at another step, or stop the run?`
        : 'Go on at a step, or stop the run?';
  const ask = wrapText(choice, width);
  const where = wrapLine(whereLine(data, flow.question, flow.told), width);
  const made = (count: number, gaps: boolean): Line[] => {
    const gap: Line[] = gaps ? [[{ t: ' ' }]] : [];
    const last = count === 0 ? [] : printed.slice(-count);
    return [
      ...gap,
      ...why,
      ...(last.length === 0
        ? []
        : [
            ...gap,
            [{ t: 'its last lines', tone: 'muted' as const }],
            ...last.flatMap((line) => textLines(line, width, 'text')),
          ]),
      ...gap,
      ...ask,
      ...where,
    ];
  };
  for (const [count, gaps] of [
    [3, true],
    [3, false],
    [2, false],
    [1, false],
  ] as const) {
    const lines = made(count, gaps);
    if (lines.length <= bodyH) return lines;
  }
  return made(0, false);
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
  lines.push(...wrapText(input === '' ? '(none)' : input, width));
  lines.push([{ t: ' ' }]);
  if (node.ended === null) {
    const now = flow.waitingFor ?? stateWords(look).whole;
    lines.push(...kvLines('now', now, width, look.tone));
  } else {
    const how = [node.result ?? node.state, spanClock(node.started, node.ended, data.now)].join(
      ' · ',
    );
    lines.push(...kvLines('result', how, width, look.tone));
  }
  for (const kv of flow.summary ?? []) {
    if (kv.label === 'waits for' || kv.label === 'ended') continue;
    lines.push(...kvLines(kv.label, kv.value, width));
  }
  if (detail?.plan !== undefined) {
    lines.push(...kvLines('plan changed', detail.plan.text, width, 'wait'));
    lines.push(...commandLines('to see it:', detail.plan.command, width));
  }
  lines.push(...questionLines(data, node, width));
  return lines;
}

/**
 * A label and a command on one line, else the command under its label: a command is wrapped, never
 * cut, so it can be copied whole.
 */
function commandLines(label: string, command: string, width: number): Line[] {
  if (textWidth(label) + 1 + textWidth(command) <= width) {
    return [[{ t: `${label} `, tone: 'muted' }, { t: command }]];
  }
  return [...wrapText(label, width, { tone: 'muted' }), ...wrapText(command, width)];
}

/** What a waiting `you` step gets to judge: each text, then the command for the change of the run. */
function givenLines(given: StepGiven, width: number): Line[] {
  const lines: Line[] = [];
  for (const one of given.texts) {
    lines.push([{ t: ' ' }], ...wrapText(one.name, width, { tone: 'muted' }));
    if (one.kind === 'file') lines.push(...wrapText(one.lines.join(' '), width));
    else if (one.lines.length === 0) lines.push([{ t: '(empty)', tone: 'muted' }]);
    else lines.push(...textLines(one.lines.join('\n'), width, 'text'));
    if (one.more > 0) {
      const label = `and ${one.more} more line${one.more === 1 ? '' : 's'}:`;
      lines.push(...commandLines(label, one.command, width));
    }
  }
  lines.push([{ t: ' ' }], ...commandLines('what changed:', given.diff, width));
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
  // Only while it waits: once answered there is nothing left to judge.
  if (flow.question !== null && detail?.given != null) {
    lines.push(...givenLines(detail.given, width));
  }
  if (flow.question === null) {
    const brief = entry?.brief ?? null;
    if (brief !== null) {
      lines.push(...askedLines(withoutCommand(brief), width, 'muted'));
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
  const all = wrapText(command, room, {
    tone: 'accent',
    first: [{ t: '$ ', tone: 'accent', deco: true }],
  });
  const kept = all.slice(0, most);
  if (all.length > most) {
    const text = kept[most - 1]!.at(-1)!;
    text.t = `${takeCols(text.t, Math.max(0, room - 1))}…`;
  }
  return kept;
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
    ? wrapText(why, a.width, { tone: 'dim' })
    : textLines(text.trimEnd(), a.width, 'text');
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
    // What a failed command printed opens at its end, where the error is.
    anchor: (soFar || failedCommand(node)) && !none ? 'bottom' : 'top',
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
    lines.push(...askedLines(withoutCommand(ask.question), width, open ? 'wait' : 'text'));
    if (open && ask.dir === 'asked' && node.asks?.to === TO_YOU) {
      lines.push(whereLine(data, node.asks.question, null));
    }
    if (!open) {
      const when = ask.answered === null ? '' : ` at ${clockText(ask.answered, data.now)}`;
      lines.push([{ t: `answered${ask.by ? ` by ${ask.by}` : ''}${when}`, tone: 'ok' }]);
      lines.push(
        ...wrapText(ask.answer ?? '', width - 2, {
          tone: 'text',
          first: [{ t: '  ', deco: true }],
        }),
      );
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
function groupRows(data: TreeData, row: Row): { head: Line[]; lines: Line[] } {
  const ids = row.group?.items ?? row.flowGroup?.items ?? [];
  const items = ids.map((id) => nodeOf(data, id)).filter((n): n is TreeNode => n !== undefined);
  const label = row.group
    ? `${groupLabel(row.group)} (${row.group.count})`
    : `flow ${row.flowGroup?.name ?? ''} ×${row.flowGroup?.count ?? 0}`;
  const rows = new Map(allRows(data).map((r) => [r.id, r]));
  const lines: Line[] = [[{ t: ' ' }]];
  for (const n of items) {
    const at = rows.get(n.id);
    const look = at ? lookOf(data, at) : undefined;
    const what = n.kind === 'flow-run' ? (n.flow?.name ?? 'flow') : rowName(n);
    lines.push([
      {
        t: pad(look?.word ?? '', STATE_W),
        tone: look?.tone ?? 'muted',
        bold: look?.tone === 'wait',
      },
      { t: `${what}  ${n.title}` },
    ]);
  }
  const under = (n: TreeNode): string[] => [n.id, ...below(data, n.id).map((m) => m.id)];
  const waits = data.questions.filter((q) => items.some((n) => under(n).includes(q.from)));
  if (waits.length > 0) {
    lines.push([{ t: ' ' }]);
    for (const q of waits) {
      lines.push([{ t: `? ${questionWords(data, q)}`, tone: 'wait' }]);
    }
  }
  return {
    head: [[{ t: label, bold: true }], [{ t: `${items.length} here`, tone: 'muted' }]],
    lines,
  };
}

/** The right side: the selected item's head, itself, and the foot with Stop (P43). */
function liveOf(a: LiveArgs): LiveBody {
  const { data, node, width, height } = a;
  // The lines at the top wrap; a small pane keeps most of its room for what is under them.
  const wrapped = (lines: Line[]): Line[] => lines.flatMap((line) => wrapLine(line, width));
  const topLines = (lines: Line[]): Line[] => {
    const all = wrapped(lines);
    const most = Math.max(lines.length, Math.floor(height / 3));
    if (all.length > most) all[most - 1] = [...all[most - 1]!, ...all[most]!];
    return all.slice(0, most).map((line) => fitLine(line, width));
  };
  const watchOnly = fitLine([{ t: a.note ?? 'watch only', tone: 'muted' }], width);
  // An agent's brief takes two lines of the head; a click shows the rest of it.
  const briefed = (first: Line, rest: string): { lines: Line[]; brief: number } => {
    const open = a.briefOpen;
    const all = open
      ? [
          ...wrapLine([...first, { t: rest.split('\n')[0] ?? '' }], width),
          ...rest
            .split('\n')
            .slice(1)
            .flatMap((line) => textLines(line, width, 'text')),
        ]
      : wrapLine([...first, { t: rest.split('\n')[0] ?? '' }], width);
    const more = all.length > 2 || rest.trim().includes('\n');
    let lines = open ? all.slice(0, Math.max(2, height - 5)) : all.slice(0, 2);
    if (!open && more) {
      const last = lines.at(-1)!;
      const cut = fitLine(last, width - 1);
      // Only the padding at the end goes: a space between two words is one of them.
      while (cut.length > 0 && cut.at(-1)!.t.trim() === '') cut.pop();
      lines = [...lines.slice(0, -1), [...cut, { t: '…', tone: 'muted' }]];
    }
    return { lines: lines.map((line) => fitLine(line, width)), brief: more ? lines.length : 0 };
  };
  const scrolled = (head: Line[], lines: Line[], foot: Line): LiveBody => ({
    head: topLines(head),
    rows: [],
    scroll: { lines: wrapped(lines), anchor: 'top' },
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
        ...(other.folder !== null && !sameFolder(other.folder, data.folder)
          ? [fitLine([{ t: other.folder, tone: 'muted' as const }], width)]
          : other.process !== null
            ? [fitLine([{ t: other.process, tone: 'muted' as const }], width)]
            : []),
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
        ? `${p.waits} of them ${p.waits === 1 ? 'has' : 'have'} something waiting for you`
        : 'none has anything waiting for you';
    return scrolled(
      [
        fitLine([{ t: `${p.left} older session${p.left === 1 ? '' : 's'}`, bold: true }], width),
        fitLine([{ t: 'not shown yet', tone: 'muted' }], width),
      ],
      [
        [{ t: ' ' }],
        [
          {
            t: `${p.left} older ${p.left === 1 ? 'root is' : 'roots are'} behind this row; ${waits}.`,
          },
        ],
        [{ t: `enter, → or a click shows ${p.more} more.`, tone: 'muted' }],
      ],
      watchOnly,
    );
  }
  if (!node && a.row && (a.row.group || a.row.flowGroup)) {
    const g = groupRows(data, a.row);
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
  const detail = a.detail?.id === node.id ? a.detail : undefined;
  const said = stateWords(look);
  const held = isHeld(node);
  const top = held
    ? briefed(
        [
          { t: 'held  ', tone: 'wait' },
          {
            t: `${node.flow!.name}${node.flow!.n == null ? '' : ` #${node.flow!.n}`}`,
            bold: true,
          },
          { t: '  ' },
        ],
        detail?.input ?? node.title,
      )
    : briefed(
        [
          { t: said.word === '' ? '' : `${said.word}  `, tone: look.tone },
          { t: rowName(node), bold: true },
          { t: '  ' },
        ],
        rowTitle(node) === '' ? '' : (detail?.input ?? rowTitle(node)),
      );
  const facts: Line = held
    ? [
        {
          t: [
            `since ${spanClock(node.started, null, data.now).replace(/–$/, '')}`,
            node.flow!.of == null
              ? `${node.flow!.reached ?? 0} steps`
              : `${node.flow!.reached ?? 0} of ${node.flow!.of} steps`,
            `${tokensText(node.tokens)} tokens`,
          ].join(' · '),
          tone: 'muted',
        },
      ]
    : [
        {
          t: [
            node.insteadOf
              ? `${node.insteadOf.ran} instead of ${node.insteadOf.model} (${node.insteadOf.why})`
              : node.model,
            node.plan === undefined ? '' : `plan: ${node.plan}`,
            `${spanClock(node.started, node.ended, data.now)} by ${startedBy(data, node)}`.trim(),
            node.path === '' || sameFolder(node.path, data.folder) ? '' : node.path,
            node.guessed ? 'session guessed from the time it started' : '',
          ]
            .filter((one) => one !== '')
            .join(' · '),
          tone: 'muted',
        },
        {
          // The word before the name isn't said again.
          t: said.text === '' ? '' : ` · ${said.text}`,
          tone: look.tone,
        },
        ...(node.standing === undefined
          ? []
          : [{ t: ` · ${node.standing}`, tone: 'text' as const }]),
        { t: ` · ${tokensText(node.tokens)} tokens`, tone: 'muted' },
      ];
  const head: Line[] = [...top.lines, ...topLines([facts])];
  const label = node.standing === undefined ? 'go on:' : 'to merge:';
  for (const command of node.commands ?? []) head.push(...commandLines(label, command, width));
  if (node.warns !== undefined) head.push(...wrapText(node.warns, width, { tone: 'wait' }));
  if (node.undo !== undefined) head.push(...commandLines('undo:', node.undo, width));
  if (a.said !== undefined) {
    const tone: Tone = a.said.ok ? 'ok' : 'wait';
    const told = a.said.lines.flatMap((line) => wrapText(line, width, { tone }));
    head.push(...told.slice(0, Math.max(3, Math.floor(height / 2) - head.length)));
  }
  const brief = top.brief;
  const bodyH = Math.max(1, height - head.length - 1);
  let rows: (Line | string)[] = [];
  let lines: Line[] | undefined;
  let groups: (number | undefined)[] | undefined;
  let anchor: 'top' | 'bottom' = 'top';
  let ended = '';
  // Only a chat, a log or a terminal says in the foot that it is all there is (P43).
  let isLog = false;
  if (a.pick !== undefined) {
    head.push([{ t: 'open which file? ↑ ↓ and enter, or a click; esc closes', tone: 'accent' }]);
    lines = pickLines(a.files, a.pick, width);
    groups = a.files.map((_, at) => at);
  } else if (a.diff !== undefined) {
    lines = diffLines(a.diff, width);
  } else if (held) {
    lines = heldRows(data, node, detail, a.output, width, bodyH);
  } else if (node.kind === 'flow-run') {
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
    if (a.chat !== undefined && (a.chat.lines.length > 0 || isLive(node))) {
      const none = a.chat.lines.length === 0;
      chat = none ? [[{ t: 'Nothing printed yet.', tone: 'dim' }]] : a.chat.lines;
      groups = [...wrapped(asks).map(() => undefined), ...a.chat.groups];
      ended = a.watch.kind === 'log' && !isLive(node) ? a.watch.note : '';
      if (isLive(node) && a.scrolledUp) ended = 'scrolled up · ] or the wheel goes to the newest';
      isLog = true;
      anchor = 'bottom';
    } else if (a.watch.kind === 'terminal' && a.screenView.kind === 'screen') {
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
  if (a.confirm?.id === node.id && (a.confirm.act !== 'stop' || a.stop)) {
    const by = startedBy(data, node);
    const [yes, no] = answersTo(a.confirm.act);
    // The two answers always show: a long name gives way to them.
    const answers: Line = [
      { t: yes.slice(0, 1), tone: 'accent', bold: true },
      { t: `${yes.slice(1)}  ` },
      { t: no.slice(0, 1), tone: 'accent', bold: true },
      { t: no.slice(1) },
    ];
    const under = a.stop?.under ?? 0;
    const asked: Line =
      a.confirm.act !== 'stop'
        ? [{ t: `${ACT_WORDS[a.confirm.act].ask}?`, tone: 'text' }]
        : [
            { t: 'Stop ', tone: 'text' },
            { t: node.agent, bold: true },
            ...(under > 0 ? [{ t: ` and ${under} under it` }] : []),
            { t: `? ${by} is told.` },
          ];
    const room = Math.max(0, width - lineWidth(answers) - 2);
    foot = fitLine(
      [...fitLine(asked, Math.min(room, lineWidth(asked))), { t: '  ' }, ...answers],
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
          ? `${spanClock(node.started, node.ended, data.now)} · ${ended || 'this is all it said and did'}`
          : '');
    const button: Line =
      live && a.stop !== undefined ? [{ t: 's', tone: 'accent', bold: true }, { t: ' Stop' }] : [];
    const room = Math.max(0, width - lineWidth(button) - 1);
    foot = fitLine([...fitLine([{ t: text, tone: 'muted' }], room), { t: ' ' }, ...button], width);
  }
  if (lines !== undefined) {
    const scroll = { lines: wrapped(lines), anchor, ...(groups ? { groups } : {}) };
    return { head, rows: [], scroll, foot, brief };
  }
  return { head, rows: fill(rows, bodyH, blank(width)), foot, brief };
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
