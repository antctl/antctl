// The Work screen's right side for a `cmd` step, drawn by the real `Ui` on fake terminal streams
// (FR-17.18): the command stays in view over what it printed.
import { PassThrough, Writable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { render, type Instance } from 'ink';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TreeData, TreeNode, TreeRoot } from '../src/tree/build.js';
import { Ui } from '../src/ui/app.js';
import { HELP_LINES, NARROW, STATE_WORDS } from '../src/ui/model.js';
import type { TerminalEvent, UiMouse } from '../src/ui/mouse.js';
import type { RunScreenState } from '../src/ui/run-screen.js';
import type { UiSource } from '../src/ui/source.js';

const DOWN = '\u001b[B';
const WAIT = { timeout: 5_000, interval: 20 };

const ROOT = {
  id: 'session:s',
  kind: 'session',
  label: 'one',
  session: {
    id: 's',
    tool: 'x',
    pid: 1,
    name: 'one',
    started: '',
    ended: null,
    lastActive: '',
    alive: true,
    left: null,
  },
  current: true,
  process: null,
  folder: '/work',
  latest: '',
} as unknown as TreeRoot;

type Flow = NonNullable<TreeNode['flow']>;

const flowInfo = (extra: Partial<Flow> = {}): Flow => ({
  run: 'run',
  name: 'ship',
  step: 'check',
  pass: 1,
  n: 1,
  seq: 1,
  actor: 'command',
  answer: null,
  command: null,
  output: null,
  outputFile: null,
  branch: null,
  waitingFor: null,
  answers: null,
  question: null,
  summary: null,
  input: null,
  ...extra,
});

const node = (id: string, parent: string | null, extra: Partial<TreeNode>): TreeNode => ({
  id,
  parent,
  agent: id,
  title: id,
  model: '',
  tool: '',
  state: 'working',
  asks: null,
  after: null,
  started: null,
  ended: null,
  tokens: 0,
  run: null,
  why: null,
  path: '',
  result: null,
  kind: 'task',
  root: ROOT.id,
  flow: null,
  running: extra.state === undefined || extra.state === 'working',
  waitsForYou: false,
  toDecide: false,
  ...extra,
});

/** One session, one running flow run and one `cmd` step under it. */
function treeOf(step: Partial<TreeNode>, flow: Partial<Flow>): TreeData {
  const now = new Date();
  const started = new Date(now.getTime() - 5 * 60_000 - 5_000).toISOString();
  const state = step.state ?? 'working';
  return {
    folder: '/work',
    now: now.toISOString(),
    session: null,
    roots: [ROOT],
    nodes: [
      node('run', null, { kind: 'flow-run', started, flow: flowInfo() }),
      node('check', 'run', {
        kind: 'flow-step',
        started: state === 'queued' ? null : started,
        ended: state === 'done' ? now.toISOString() : null,
        flow: flowInfo({ command: 'npm run check', ...flow }),
        ...step,
      }),
    ],
    flows: [],
    counts: { flowRuns: 1, questions: 0 },
    questions: [],
    toDecide: [],
    history: [],
  };
}

let open: Instance | undefined;
afterEach(() => {
  open?.unmount();
  open = undefined;
});

/** Draws the UI, at 120x40 unless told, and moves down to the last row, until `ready` sees it. */
async function show(
  tree: TreeData,
  liveOutput: () => string | undefined = () => undefined,
  {
    watch = { kind: 'log', lines: [], note: '' },
    ready = (line: string) => line.startsWith('$ '),
    columns = 120,
    rows = 40,
    mouse,
  }: {
    watch?: Awaited<ReturnType<UiSource['watch']>>;
    ready?: (line: string) => boolean;
    columns?: number;
    rows?: number;
    mouse?: UiMouse;
  } = {},
): Promise<{ right: () => string[]; untrimmed: () => string[]; press: (key: string) => void }> {
  let frame = '';
  const stdout = Object.assign(
    new Writable({
      write(chunk: Buffer, _encoding, done) {
        // In debug mode every write of the frame is the whole screen.
        const text = stripVTControlCharacters(chunk.toString());
        if (text.includes('Tree')) frame = text;
        done();
      },
    }),
    { columns, rows, isTTY: true },
  );
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => undefined,
    ref: () => undefined,
    unref: () => undefined,
  });
  const screenState: RunScreenState = { view: { kind: 'none' }, version: 0 };
  const source: UiSource = {
    read: () => Promise.resolve(tree),
    signal: () => Promise.resolve(1),
    watch: () => Promise.resolve(watch),
    liveOutput: () => Promise.resolve(liveOutput()),
    output: () => Promise.resolve(''),
    stop: () => Promise.resolve([]),
    close: () => Promise.resolve(),
    screen: {
      subscribe: () => () => undefined,
      get: () => screenState,
      follow: () => undefined,
    } as unknown as UiSource['screen'],
  };
  open = render(
    createElement(Ui, { source, mouse, folder: '/work', depth: 'none', refreshMs: 100 }),
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
      debug: true,
    },
  );
  /**
   * The right side's lines as drawn: what is after the divider, its indent kept. Every line of a
   * narrow window, where it stands under the tree.
   */
  const untrimmed = (): string[] => {
    const all = frame.split('\n');
    if (columns < NARROW) return all.map((line) => line.trimEnd());
    return all
      .filter((line) => line.includes('│'))
      .map((line) => line.slice(line.indexOf('│') + 1).trimEnd());
  };
  /** The right side's lines, trimmed. */
  const right = (): string[] => untrimmed().map((line) => line.trim());
  const press = (key: string): void => {
    stdin.write(key);
  };
  await vi.waitFor(() => {
    // The step is the last row, so one key too many does no harm.
    if (!right().some(ready)) {
      press(DOWN);
      throw new Error(`the step is not selected:\n${frame}`);
    }
  }, WAIT);
  return { right, untrimmed, press };
}

/** The numbered lines `<word>-001` to `<word>-<count>`. */
const numbered = (word: string, from: number, to: number): string[] =>
  Array.from({ length: to - from + 1 }, (_, i) => `${word}-${String(from + i).padStart(3, '0')}`);

describe('a command step on the right side of the UI (FR-17.18)', () => {
  it('says how long a working step has run while nothing is printed', async () => {
    const { right } = await show(treeOf({}, {}));
    await vi.waitFor(() => {
      expect(right()).toContain('$ npm run check');
      expect(right()).toContain('Nothing printed yet; it has been running for 5m.');
    }, WAIT);
  });

  it('follows the end of what a working step prints, and scrolls with [ and ]', async () => {
    let lines = numbered('row', 1, 200);
    const { right, press } = await show(treeOf({}, {}), () => lines.join('\n'));
    const printed = (): string[] => right().filter((line) => /^row-\d+$/.test(line));
    // 38 rows of pane, less 6 of head and the foot: 31 lines of output.
    await vi.waitFor(() => expect(printed()).toEqual(numbered('row', 170, 200)), WAIT);

    lines = numbered('row', 1, 230);
    await vi.waitFor(() => expect(printed()).toEqual(numbered('row', 200, 230)), WAIT);

    // A page keeps one line of the last one in view.
    press('[');
    await vi.waitFor(() => expect(printed()).toEqual(numbered('row', 170, 200)), WAIT);
    press(']');
    await vi.waitFor(() => expect(printed()).toEqual(numbered('row', 200, 230)), WAIT);
  }, 30_000);

  it('shows the whole output of an ended step from its top', async () => {
    const output = numbered('out', 1, 60).join('\n');
    const { right } = await show(treeOf({ state: 'done' }, { output }));
    await vi.waitFor(() => {
      expect(right().filter((line) => /^out-\d+$/.test(line))).toEqual(numbered('out', 1, 31));
    }, WAIT);
  });

  it('says that no output was kept when an ended step has none', async () => {
    const { right } = await show(treeOf({ state: 'done' }, {}));
    await vi.waitFor(() => expect(right()).toContain('No output was kept.'), WAIT);
    expect(right().join('\n')).not.toContain('It printed nothing.');
  });

  it('says a queued step has not started', async () => {
    const { right } = await show(treeOf({ state: 'queued' }, {}));
    await vi.waitFor(() => expect(right()).toContain('Not started yet.'), WAIT);
  });

  it('cuts a very long command after three lines and keeps the output in view', async () => {
    const command = `${numbered('arg', 1, 40).join(' ')} the-very-end`;
    const { right } = await show(treeOf({}, { command }));
    await vi.waitFor(() => expect(right()).toContain('printed'), WAIT);
    const lines = right();
    const from = lines.findIndex((line) => line.startsWith('$ '));
    const to = lines.indexOf('printed');
    // Three lines of the command, a gap, then the heading of the output.
    expect(to - from).toBe(4);
    expect(lines[from]).toMatch(/^\$ arg-001 /);
    expect(lines[from + 2]).toMatch(/…$/);
    expect(lines[from + 3]).toBe('');
    expect(lines.join('\n')).not.toContain('the-very-end');
  });
});

describe('the help (FR-17.17)', () => {
  const words = (lines: readonly string[]): string => lines.join(' ').replace(/\s+/g, ' ');
  const plain = (text: string): string => text.replace(/\s+/g, ' ');

  it('scrolls to every key in a small window, and says that there is more', async () => {
    const { right, press } = await show(treeOf({}, {}), undefined, { columns: 80, rows: 24 });
    press('?');
    await vi.waitFor(() => expect(words(right())).toContain('more below: ↓'), WAIT);
    const seen: string[] = [];
    await vi.waitFor(() => {
      seen.push(...right());
      if (words(right()).includes('more below')) {
        press(DOWN);
        throw new Error('not at its end yet');
      }
    }, WAIT);
    const all = words(seen);
    for (const [key] of HELP_LINES) expect(all).toContain(` ${plain(key)} `);
    expect(all).toContain('more above: ↑ · esc or ? closes this help');
    expect(words(right())).toContain('reaches the session its work came from.');

    // The keys of the bar are the help's while it is open.
    expect(right().filter((line) => /^↑↓ scroll .*\? close help$/.test(line))).toHaveLength(1);
    press('?');
    await vi.waitFor(() => expect(words(right())).not.toContain('closes this help'), WAIT);
  }, 30_000);

  it('takes no click for the Stop it covers', async () => {
    let report: ((event: TerminalEvent) => void) | undefined;
    const mouse = {
      on: (told: (event: TerminalEvent) => void) => {
        report = told;
        return () => undefined;
      },
    } as unknown as UiMouse;
    const { right, press } = await show(treeOf({}, {}), undefined, { rows: 40, mouse });
    const click = (y: number): void => {
      for (const action of ['press', 'release'] as const) {
        const at = { x: 116, y, shift: false, alt: false, ctrl: false };
        report!({ kind: 'mouse', event: { button: 'left', action, ...at } });
      }
    };
    press('?');
    await vi.waitFor(() => expect(words(right())).toContain('closes this help'), WAIT);
    // Where Stop is: the last line above the bar.
    for (const y of [38, 39]) click(y);
    await new Promise((resolve) => setTimeout(resolve, 300));
    press('?');
    await vi.waitFor(() => expect(words(right())).not.toContain('closes this help'), WAIT);
    expect(words(right())).not.toContain('Keep running');
    // Without the help the same click asks.
    for (const y of [38, 39]) click(y);
    await vi.waitFor(() => expect(words(right())).toContain('Keep running'), WAIT);
  }, 30_000);

  it('is there whole in a big one, wrapped and not cut', async () => {
    const { right, press } = await show(treeOf({}, {}), undefined, { columns: 200, rows: 60 });
    press('?');
    await vi.waitFor(() => expect(right()).toContain('esc or ? closes this help'), WAIT);
    const all = words(right());
    for (const [key, what] of HELP_LINES) expect(all).toContain(plain(`${key} ${what}`));
    for (const { word, means } of STATE_WORDS) expect(all).toContain(`${word} ${means}`);
    expect(all).not.toContain('…');
  });
});

describe('the log of an agent on the right side', () => {
  it("keeps a wrapped log line's indent on the lines after it", async () => {
    const words = numbered('word', 1, 40);
    const tree = { ...treeOf({}, {}), nodes: [node('ana', null, { run: 'r1' })] };
    const { untrimmed } = await show(tree, undefined, {
      watch: { kind: 'log', lines: ['unindented', `    ${words.join(' ')}`], note: '' },
      ready: (line) => line === 'unindented',
    });
    const lines = untrimmed();
    const at = lines.findIndex((line) => line.trim() === 'unindented');
    const margin = lines[at]!.indexOf('unindented');
    const wrapped: string[] = [];
    for (const line of lines.slice(at + 1)) {
      if (!line.includes('word-')) break;
      wrapped.push(line.slice(margin));
    }
    expect(wrapped.length).toBeGreaterThan(2);
    expect(wrapped.map((line) => /^ */.exec(line)![0].length)).toEqual([
      4,
      ...wrapped.slice(1).map(() => 6),
    ]);
    expect(wrapped.flatMap((line) => line.trim().split(' '))).toEqual(words);
  });
});
