// Where the UI's data comes from (P38 point 6): the folder's tree built in this process from the
// ledger, and the daemon's terminals for watching. What writes are Stop and the keys of a job (P93),
// each the same as its command.
import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import { stopBranch } from '../cli/stop.js';
import { keptOutputFile, liveOutputFile } from '../flows/live-output.js';
import type { Context } from '../cli/context.js';
import { withLedger } from '../cli/open.js';
import { appVersion } from '../app.js';
import { readDaemonFile } from '../daemon/daemon-file.js';
import { pingPipe } from '../pipe/raw.js';
import { ledgerFile, nestDir } from '../home/home.js';
import { newerVersion, readUpdateState, updateCheckOffByEnv } from '../update/update.js';
import { openLedger, type Ledger } from '../ledger/ledger.js';
import { buildTree, type TreeData, type TreeNode } from '../tree/build.js';
import { KeptEvents } from '../tree/events.js';
import { learnStarts } from '../sessions/outside.js';
import { readTimeline, type Timeline } from '../tree/timeline.js';
import { attachTerminal, consoleCaller, listTerminals } from '../terminals/client.js';
import { HerdrClient } from '../runtime/herdr/client.js';
import { findHc } from '../runtime/herdr/detect.js';
import { loadScreenKit, type ScreenKitLoad } from '../terminals/kit.js';
import { ChatLog, JoinedChat, type ChatPart, type ChatView } from './chat.js';
import { runChatFile, runLogLines } from './log.js';
import { RunScreen, type RunTarget } from './run-screen.js';
import type { ReadyHere } from './first-screen.js';
import type { SetupSource } from './setup/types.js';
import { act, diffOf, filesOf, rowKey, type Act, type ActResult, type JobFile } from './act.js';
import { openFile } from './open-file.js';
import { shortId } from '../cli/ids.js';
import { clockText } from './model.js';
import { COMMAND, PRODUCT_NAME } from '../name.js';

/** How much of a `cmd` step's output file, while it runs or after, the UI reads. */
const OUTPUT_BYTES = 64 * 1024;

/** How long a read of the tree goes on before it lets the screen take keys and clicks. */
const SLICE_MS = 8;

/** At most this often the UI asks when the sessions' processes started. */
const STARTS_EVERY_MS = 20_000;

/** How long the background helper may take to answer: a busy one is still there. */
const PING_WAIT_MS = 500;

/** How many agents' chats are kept in memory. */
const CHATS_KEPT = 8;

/** How many turns and messages of a person that is on are shown, the newest. */
const KEPT_TURNS = 40;
const KEPT_MESSAGES = 200;

/** What the right side of the UI shows for an agent. */
export type Watch =
  | { kind: 'none'; why: string }
  | { kind: 'terminal'; target: RunTarget }
  /** Its chat, followed while it runs; plain `lines` when only its action list is kept. */
  | { kind: 'log'; lines: string[]; note: string; chat?: ChatView };

export interface UiSource {
  /** The tree now. */
  read(): Promise<TreeData>;
  /** A number that grows when the ledger changed (the daemon's change signal). */
  signal(): Promise<number>;
  /** What to show for `node`: its chat, its terminal when it writes no log, or its actions. */
  watch(node: TreeNode): Promise<Watch>;
  /**
   * What a `cmd` step printed, from the file it is in (P40 point 4): its last 64 KB, read again only
   * when the file changed. `base` is the step's folder, which a relative file is read from.
   */
  output?(file: string, base: string): Promise<string>;
  /**
   * What an ended `cmd` step printed, when it is kept apart from its named outputs (its last 64
   * KB); undefined when there is no such file.
   */
  keptOutput?(node: TreeNode): Promise<string | undefined>;
  /**
   * What a running `cmd` step has printed so far (its last 64 KB, read again only when it changed);
   * undefined when there is no file of it.
   */
  liveOutput?(node: TreeNode): Promise<string | undefined>;
  /**
   * The timeline of the selected row, read when it is selected and kept until the ledger moves
   * (P41 point 7): one indexed read per run or task.
   */
  timeline?(node: TreeNode, kids: readonly TreeNode[], hold: string | null): Promise<Timeline>;
  /** Whether the background helper runs (the header says so when it doesn't). */
  daemon?(): Promise<boolean>;
  /** Whether anything runs, waits its turn or is scheduled: only then does a stopped helper matter. */
  helperNeeded?(): Promise<boolean>;
  /** The tools and the model ready on this computer, for the first screen. */
  ready?(): Promise<ReadyHere>;
  /** Whether a `stop --all` is in force, so nothing starts (the header says so). */
  stopped?(): Promise<boolean>;
  /** A newer antctl on npm, from the file the background helper keeps (P53); none when off. */
  update?(): Promise<string | undefined>;
  /** Stops the task and every task under it; the lines say what happened. */
  stop(task: string): Promise<string[]>;
  /** Stops a flow run as `flow stop <run>` does. */
  stopFlow?(run: string): Promise<string[]>;
  /** Merges a job, or decides on it, as `merge` and `task` do; what they said. */
  act?(what: Act, task: string): Promise<ActResult>;
  /** What a job or a flow run changed, as `diff` prints it. */
  diff?(id: string): Promise<ActResult>;
  /** The files of a job or a flow run that has run, read again when its row changed. */
  files?(node: TreeNode): Promise<JobFile[]>;
  /** Opens one of them in this computer's usual program; what to say about it. */
  openFile?(file: string): Promise<string>;
  /** Whether Work has the button to Suggest flows: the folder's question has no answer yet (P68). */
  suggestOpen?(): Promise<boolean>;
  /** What the Setup screen shows (P56); without it there is no such screen. */
  setup?: SetupSource;
  /** The watch-only terminal follower. */
  screen: RunScreen;
  close(): Promise<void>;
}

/**
 * Opens the folder's ledger and what reads the terminals; `ctx` is the colony as any command gets
 * it. `viewer` is the session the UI was opened from (P46 point 4).
 */
export async function openSource(ctx: Context, folder: string, viewer?: string): Promise<UiSource> {
  const settings = await ctx.settings();
  const home = ctx.home.dir;
  const caller = consoleCaller(ctx.io.env);
  // The terminal drawing library loads while the ledger opens (it is pure JavaScript).
  const screens: ScreenKitLoad | Promise<ScreenKitLoad> = loadScreenKit();
  screens.catch(() => undefined);
  const ledger: Ledger = await openLedger(ledgerFile(home), {
    caller: ctx.caller(),
    // A write by the daemon never freezes the drawing (R06 B4).
    busyTimeoutMs: Math.min(settings.ledger.busyTimeoutMs, 1_500),
    processChain: ctx.io.processChain,
  });
  try {
    ledger.onlyYou('ui');
  } catch (error) {
    await ledger.close();
    throw error;
  }
  // The background helper is asked itself, over its pipe: an open UI starts no program to look for
  // it, and one that died no longer answers.
  const pipeOf = async (): Promise<string | undefined> => {
    const pipe = readDaemonFile(home)?.pipe ?? (await ledger.daemon())?.pipe;
    if (!pipe) return undefined;
    const pong = await pingPipe(pipe, { connectMs: PING_WAIT_MS, answerMs: PING_WAIT_MS });
    return pong ? pipe : undefined;
  };
  let client: HerdrClient | undefined;
  const program = findHc(ctx.io.env);
  const screen = new RunScreen({
    screens: await screens,
    attach: async (terminal) => {
      const pipe = await pipeOf();
      if (!pipe) throw new Error('the background helper is off');
      return attachTerminal(pipe, { terminal, caller });
    },
    ...(program
      ? {
          read: (terminal: string, lines?: number) =>
            (client ??= new HerdrClient({ program, env: ctx.io.env })).read(terminal, lines ?? 200),
          release: async () => {
            await client?.close();
            client = undefined;
          },
        }
      : {}),
  });
  const resolved = path.resolve(folder);
  let startsAt = 0;
  /** Asks beside the read, so no picture waits for it: the next one uses the answer. */
  const askStarts = (): void => {
    if (Date.now() - startsAt < STARTS_EVERY_MS) return;
    startsAt = Date.now();
    void ledger
      .sessions({ live: true })
      .then((live) => learnStarts(live))
      .catch(() => undefined);
  };
  const events = new KeptEvents(ledger);
  let slice = 0;
  const pause = async (): Promise<void> => {
    if (performance.now() - slice < SLICE_MS) return;
    await new Promise((done) => setImmediate(done));
    slice = performance.now();
  };
  const timelines = new Map<string, { at: number; question: string | null; value: Timeline }>();
  const outputs = new Map<string, { mtime: number; size: number; text: string }>();
  const files = new Map<string, { at: string; files: JobFile[] }>();
  // The chats looked at last, so going back to one reads only what was added.
  const chats = new Map<string, ChatLog>();
  const chatOf = (run: string, file: string): ChatLog => {
    const chat = chats.get(run) ?? new ChatLog(file);
    chats.delete(run);
    chats.set(run, chat);
    for (const old of [...chats.keys()].slice(0, -CHATS_KEPT)) chats.delete(old);
    return chat;
  };
  /** The last `OUTPUT_BYTES` of the file, or undefined when it isn't one. */
  const tailOf = async (file: string): Promise<string | undefined> => {
    const info = await stat(file).catch(() => undefined);
    if (!info?.isFile()) return undefined;
    const known = outputs.get(file);
    if (known?.mtime === info.mtimeMs && known.size === info.size) return known.text;
    const handle = await open(file, 'r');
    try {
      const length = Math.min(info.size, OUTPUT_BYTES);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, info.size - length);
      const text = buffer.toString('utf8');
      outputs.set(file, { mtime: info.mtimeMs, size: info.size, text });
      return text;
    } finally {
      await handle.close();
    }
  };
  /**
   * The whole conversation of a person that is on (P57), across its sessions: what was written to it
   * and by it, each turn's chat, and where it went on in a new session from its own note.
   */
  const keptChat = async (node: TreeNode): Promise<Watch> => {
    const kept = (await ledger.kept()).find((one) => one.id === node.id);
    if (!kept) return { kind: 'none', why: 'it is off' };
    const name = (ref: string): string => ref.slice(ref.indexOf(':') + 1);
    const messages = await ledger.messagesOf(kept.agent, kept.goal, kept.since, KEPT_MESSAGES);
    const parts: (Exclude<ChatPart, { log: ChatLog }> | { run: string; file: string })[] = [];
    const before = kept.runs.length - KEPT_TURNS;
    if (before > 0) parts.push({ note: `${before} earlier turns aren't shown here`, tone: 'dim' });
    const saidUntil = (at: string | undefined): void => {
      while (messages.length > 0 && (at === undefined || messages[0]!.at <= at)) {
        const one = messages.shift()!;
        const mine = one.from === kept.agent;
        parts.push({
          note: `${clockText(one.at, new Date().toISOString())} ${mine ? `to ${name(one.to)}` : name(one.from)}: ${one.text}`,
          tone: mine ? 'text' : 'accent',
        });
      }
    };
    for (const id of kept.runs.slice(-KEPT_TURNS)) {
      const run = await ledger.run(id);
      if (!run) continue;
      saidUntil(run.startedAt);
      const task = run.task === null ? undefined : await ledger.task(run.task);
      if (task) parts.push({ note: `task ${shortId(task.id)}: ${task.title}`, tone: 'accent' });
      const file = runChatFile(home, id, run.state === 'running');
      if (file !== undefined) parts.push({ run: id, file });
      if (kept.renewed?.run === id) {
        parts.push({
          note: `a new session goes on from its note: ${kept.renewed.why}`,
          tone: 'dim',
        });
      }
    }
    saidUntil(undefined);
    if (parts.length === 0) {
      return {
        kind: 'none',
        why: `it waits: write to it with ${COMMAND} message ${name(kept.agent)} "<text>"`,
      };
    }
    // The same turns and messages: the same chat, so what was opened stays open.
    const key = JSON.stringify(parts);
    if (joined?.key !== key) {
      const made = parts.map((part) => ('run' in part ? { log: new ChatLog(part.file) } : part));
      joined = { key, chat: new JoinedChat(made) };
    }
    await joined.chat.poll();
    return { kind: 'log', lines: [], chat: joined.chat, note: 'it stays on; this is all of it' };
  };
  let joined: { key: string; chat: JoinedChat } | undefined;
  /** Whether the folder was still open to suggestions, and the ledger's end it was read at. */
  let suggested: { at: number; open: boolean } | undefined;
  // The Setup screen's reader is loaded when first asked, so the UI opens as fast without it.
  let reader: Promise<SetupSource & { close(): void }> | undefined;
  const setup = (): NonNullable<typeof reader> =>
    (reader ??= import('../setup/read.js').then((read) => read.setupReader(ctx, ledger, resolved)));
  return {
    screen,
    setup: {
      list: async () => (await setup()).list(),
      item: async (id) => (await setup()).item(id),
      changed: async () => (await setup()).changed(),
      suggest: async (answer) => (await setup()).suggest(answer),
    },
    async suggestOpen() {
      const at = await ledger.historyEnd();
      if (suggested?.at !== at && suggested?.open !== false) {
        const { suggestHere } = await import('../sync/offer.js');
        suggested = { at, open: await suggestHere(ctx, ledger, resolved) };
      }
      return suggested?.open === true;
    },
    async liveOutput(node) {
      if (!node.flow) return undefined;
      // Gone between the look and the read: the same as not there.
      return tailOf(liveOutputFile(home, node.flow.run, node.id)).catch(() => undefined);
    },
    async keptOutput(node) {
      if (!node.flow) return undefined;
      const entry = await ledger.flowEntryOfTask(node.id);
      if (!entry) return undefined;
      return tailOf(keptOutputFile(home, node.flow.run, entry.id)).catch(() => undefined);
    },
    async output(file, base) {
      const place = [path.resolve(base, file), path.resolve(resolved, file)];
      for (const one of place) {
        const text = await tailOf(one);
        if (text !== undefined) return text;
      }
      throw new Error(`can't read ${file}`);
    },
    read: () => {
      askStarts();
      return buildTree(ledger, {
        ...{ home, folder: resolved, viewer, pause },
        events: (since) => events.from(since),
      });
    },
    async timeline(node, kids, hold) {
      // By item: what is read is its own, also between the steps of one run.
      const at = await ledger.historyEnd();
      const question = node.flow?.question ?? null;
      const known = timelines.get(node.id);
      const same = known !== undefined && known.question === question;
      if (same && known.at === at) return known.value;
      // What a waiting step gets doesn't change while it waits: it isn't read again.
      const value = await readTimeline(ledger, node, kids, hold, same ? known.value.given : null);
      timelines.set(node.id, { at, question, value });
      return value;
    },
    async daemon() {
      return (await pipeOf()) !== undefined;
    },
    helperNeeded: async () => (await import('./ready.js')).helperNeeded(ledger, home),
    ready: async () => (await import('./ready.js')).readyHere(ledger, home),
    async stopped() {
      return (await ledger.hold()) !== undefined;
    },
    async update() {
      if (!settings.updateCheck || updateCheckOffByEnv(ctx.io.env)) return undefined;
      const state = readUpdateState(nestDir(ctx.io.env, ctx.io.homedir, ctx.io.cwd));
      return newerVersion(appVersion(), state.latest);
    },
    signal: () => ledger.historyEnd(),
    async watch(node) {
      if (node.kept) return keptChat(node);
      if (node.run === null) {
        return node.state === 'queued'
          ? { kind: 'none', why: 'queued' }
          : { kind: 'none', why: 'this agent has no run yet' };
      }
      const run = await ledger.run(node.run);
      if (!run) return { kind: 'none', why: 'its run is gone' };
      const running = run.state === 'running';
      const file = runChatFile(home, run.id, running);
      if (file !== undefined) {
        const chat = chatOf(run.id, file);
        await chat.poll();
        return { kind: 'log', lines: [], chat, note: 'this is all it said and did' };
      }
      if (running) {
        if (run.runtime !== 'native' && run.terminal) {
          return {
            kind: 'terminal',
            target: { run: run.id, terminal: run.terminal, manager: true },
          };
        }
        const pipe = await pipeOf();
        if (pipe) {
          const list = await listTerminals(pipe, caller, 5_000).catch(() => undefined);
          const found = list?.on
            ? list.terminals.find((one) => one.kind === 'run' && one.labels.run === run.id)
            : undefined;
          if (found) return { kind: 'terminal', target: { run: run.id, terminal: found.id } };
        }
      }
      const lines = runLogLines(home, run.id);
      return {
        kind: 'log',
        lines,
        note: running
          ? "its terminal can't be watched here; this is what it printed so far"
          : 'these are its actions; the rest is no longer kept',
      };
    },
    stop: (task) =>
      withLedger(ctx, (open) => stopBranch(open, task, `stopped from the ${PRODUCT_NAME} UI`), {
        poke: true,
        snapshot: false,
      }),
    stopFlow: async (run) => {
      const stopped = await withLedger(ctx, (open) => open.stopFlow(run), {
        poke: true,
        snapshot: false,
      });
      return [`stopped flow run ${run}: ${stopped.stopping.length} live run(s) end stopped`];
    },
    act: (what, task) => act(ctx, what, task),
    diff: (id) => diffOf(ctx, id),
    async files(node) {
      const at = rowKey(node);
      const known = files.get(node.id);
      if (known?.at === at) return known.files;
      const read = await filesOf(ctx, ledger, node);
      files.delete(node.id);
      files.set(node.id, { at, files: read });
      for (const old of [...files.keys()].slice(0, -CHATS_KEPT)) files.delete(old);
      return read;
    },
    openFile: (file) => openFile(file, ctx.io.env),
    async close() {
      await screen.close().catch(() => undefined);
      if (reader) (await reader.catch(() => undefined))?.close();
      await ledger.close();
    },
  };
}
