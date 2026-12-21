// P12 phase 1: the terminal host (FR-11.30, FR-17.01, FR-17.02, FR-17.03, FR-17.06; ADR-0032,
// ADR-0003, ADR-0023). A fake interactive program runs in a real pseudo-terminal in the host, and
// consoles attach to it over the pipe: it keeps running with none attached; two consoles attached
// one after the other get the same screen; what's typed reaches it; the terminal's size follows the
// console that typed last; its exit code comes back; an agent's terminal is for watching only; a
// caller inside a run can't attach to a main session's; the scrollback setting holds; the daemon
// owns the host and ends its terminals when it stops. Where the pseudo-terminal can't load, the
// host is off and says why, and doctor says the UI shows an agent's log. The tests that
// need a pseudo-terminal skip only on a platform the package ships no binary for.
import { homedir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { coreCaller, localCaller, type RunIdentity } from '../src/cli/caller.js';
import { Daemon } from '../src/daemon/daemon.js';
import { checkTerminals } from '../src/doctor/terminals.js';
import { AppError } from '../src/errors.js';
import { ledgerFile } from '../src/home/home.js';
import { ModHost } from '../src/host/client.js';
import { CALL_EVENTS, openLedger, type Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { PipeServer } from '../src/pipe/server.js';
import { isAlive, startTimes } from '../src/proc/start-time.js';
import type { ProcessInfo } from '../src/proc/tree.js';
import { tokenForTurn } from '../src/runs/token.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { attachTerminal, listTerminals, type TerminalAttachment } from '../src/terminals/client.js';
import { TerminalHost, type OpenTerminal } from '../src/terminals/host.js';
import { loadTerminalKit, type KitLoader } from '../src/terminals/kit.js';
import { folder } from './work-helpers.js';

const FAKE_SCREEN = fileURLToPath(new URL('./fixtures/fake-screen.mjs', import.meta.url));
const require = createRequire(import.meta.url);
const { Terminal } = require('@xterm/headless') as typeof import('@xterm/headless');

/** The OS and CPU pairs the pseudo-terminal ships binaries for (ADR-0032 point 3). */
const SUPPORTED = [
  'win32-x64',
  'win32-arm64',
  'darwin-x64',
  'darwin-arm64',
  'linux-x64',
  'linux-arm64',
];
const HAS_BINARY = SUPPORTED.includes(`${process.platform}-${process.arch}`);

const OUTSIDE = { pid: process.pid };
const failing: KitLoader = () =>
  Promise.resolve({ on: false, why: 'no binary for this machine (a test)' });

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function until<T>(
  what: string | (() => string),
  check: () => T | undefined | false,
  ms = 20_000,
) {
  const end = Date.now() + ms;
  for (;;) {
    const found = check();
    if (found) return found;
    if (Date.now() > end)
      throw new Error(`timed out waiting for ${typeof what === 'string' ? what : what()}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** The text an emulator shows after `data`: each line of its scrollback and screen, trimmed. */
function render(data: string, cols: number, rows: number): Promise<string[]> {
  const term = new Terminal({ cols, rows, scrollback: 100_000, allowProposedApi: true });
  return new Promise((resolve) =>
    term.write(data, () => {
      const buffer = term.buffer.active;
      const lines: string[] = [];
      for (let i = 0; i < buffer.length; i++) {
        lines.push(buffer.getLine(i)?.translateToString(true) ?? '');
      }
      term.dispose();
      while (lines.length > 0 && lines.at(-1) === '') lines.pop();
      resolve(lines);
    }),
  );
}

/** A console's view: its screen, then every output since, as text it can wait on. */
function watch(attachment: TerminalAttachment) {
  let data = attachment.screen.data;
  const denied: string[] = [];
  const sizes: { cols: number; rows: number }[] = [];
  let size = { cols: attachment.screen.cols, rows: attachment.screen.rows };
  attachment.on('output', (chunk) => void (data += chunk));
  attachment.on('denied', (why) => void denied.push(why));
  attachment.on('resized', (next) => {
    sizes.push(next);
    size = next;
  });
  return {
    denied,
    sizes,
    get data() {
      return data;
    },
    /** Its screen as drawn at the terminal's current size. */
    lines: () => render(data, size.cols, size.rows),
    /** Waits until the raw output holds `text`. */
    saw: (text: string) =>
      until(
        () => `"${text}" on the screen; the last output: ${JSON.stringify(data.slice(-400))}`,
        () => data.includes(text),
      ),
    /** Waits until its screen, as drawn, passes `check`; the lines then. */
    drawn: async (check: (lines: string[]) => boolean): Promise<string[]> => {
      const end = Date.now() + 20_000;
      for (;;) {
        const lines = await render(data, size.cols, size.rows);
        if (check(lines)) return lines;
        if (Date.now() > end) {
          throw new Error(`timed out waiting for the screen; it shows ${JSON.stringify(lines)}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },
    /** Where the output is now, for `sawSince`. */
    mark: () => data.length,
    /** Waits until the output since `mark` matches `pattern`. */
    sawSince: (mark: number, pattern: RegExp) =>
      until(`${pattern} on the screen`, () => pattern.test(data.slice(mark))),
  };
}

interface Served {
  home: string;
  ledger: Ledger;
  host: TerminalHost;
  pipe: PipeServer;
}

/** A folder, its ledger, a terminal host and a pipe serving its consoles. */
async function served(
  options: {
    loader?: KitLoader;
    scrollback?: number;
    processChain?: (pid: number) => Promise<ProcessInfo[]>;
  } = {},
): Promise<Served> {
  const home = await folder();
  const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
  const host = await TerminalHost.start({
    ...(options.loader ? { loader: options.loader } : {}),
    scrollback: () => options.scrollback ?? DEFAULT_SETTINGS.ui.scrollback,
  });
  const pipe = await PipeServer.start({
    ledger,
    terminals: host,
    ...(options.processChain ? { processChain: options.processChain } : {}),
  });
  cleanups.push(async () => {
    await host.close();
    await pipe.stop();
    await ledger.close();
  });
  return { home, ledger, host, pipe };
}

/** The fake program in a new terminal of `host`. */
function fake(host: TerminalHost, more: Partial<OpenTerminal> = {}, args: string[] = []) {
  return host.open({
    argv: [process.execPath, FAKE_SCREEN, ...args],
    cwd: process.cwd(),
    env: process.env,
    cols: 80,
    rows: 24,
    kind: 'desk',
    labels: { space: 'test' },
    ...more,
  });
}

describe.skipIf(!HAS_BINARY)('the terminal host (ADR-0032; FR-11.30)', { timeout: 60_000 }, () => {
  it('loads the pseudo-terminal and the emulator on this machine (ADR-0003, ADR-0032)', async () => {
    const load = await loadTerminalKit();
    expect(load.on, load.on ? '' : load.why).toBe(true);
    const host = await TerminalHost.start();
    expect(host.state).toEqual({ on: true, describe: expect.stringContaining('@lydell/node-pty') });
  });

  it('keeps a program running with no console attached, and two consoles attached one after the other see the same screen (FR-17.02, FR-17.03)', async () => {
    const { host, pipe } = await served();
    const terminal = fake(host);
    // Nobody attached: the program starts and draws anyway.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(host.list()).toEqual([
      expect.objectContaining({
        id: terminal.id,
        kind: 'desk',
        labels: { space: 'test' },
        attached: 0,
      }),
    ]);

    const first = await attachTerminal(pipe.address, {
      terminal: terminal.id,
      cols: 80,
      rows: 24,
      caller: OUTSIDE,
    });
    expect(first.terminal).toEqual(
      expect.objectContaining({ id: terminal.id, access: 'type', cols: 80, rows: 24 }),
    );
    const seen = watch(first);
    await seen.drawn((lines) => lines.includes('fake screen') && lines.includes('> '));
    first.input('hello there\r');
    // What the first console drew from its screen and the output since, once the program is done
    // drawing: the answer, the next prompt and the status line.
    const drawn = await seen.drawn(
      (lines) =>
        lines[lines.indexOf('you said: hello there') + 1] === '> ' &&
        lines.at(-1) === '[status] 1 line(s) 80x24',
    );
    await first.detach();

    // Nobody attached again; the program goes on.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(
      await isAlive({
        pid: terminal.pid,
        startedAt: (await startTimes([terminal.pid])).get(terminal.pid)!,
      }),
    ).toBe(true);
    expect(host.list()[0]?.attached).toBe(0);

    const second = await attachTerminal(pipe.address, {
      terminal: terminal.id,
      cols: 80,
      rows: 24,
      caller: OUTSIDE,
    });
    expect(await render(second.screen.data, 80, 24)).toEqual(drawn);
    const third = await attachTerminal(pipe.address, {
      terminal: terminal.id,
      cols: 80,
      rows: 24,
      caller: OUTSIDE,
    });
    expect(third.screen.data).toBe(second.screen.data);
    expect(host.list()[0]?.attached).toBe(2);
    // Both see what comes next.
    const two = watch(second);
    const three = watch(third);
    second.input('again\r');
    await two.saw('you said: again');
    await three.saw('you said: again');
    await second.detach();
    await third.detach();
  });

  it('passes what is typed to the program, and gives back its exit code (FR-17.06)', async () => {
    const { host, pipe } = await served();
    const terminal = fake(host);
    const attached = await attachTerminal(pipe.address, {
      terminal: terminal.id,
      cols: 80,
      rows: 24,
      caller: OUTSIDE,
    });
    const seen = watch(attached);
    await seen.saw('ready');
    attached.input('exit 3\r');
    await seen.saw('you said: exit 3');
    const end = await attached.ended;
    expect(end.exit).toEqual({ code: 3, signal: null });
    expect(await terminal.exited).toEqual({ code: 3, signal: null });
    expect(host.list()).toEqual([]);
    // An ended terminal is gone: attaching is refused.
    await expect(
      attachTerminal(pipe.address, { terminal: terminal.id, cols: 80, rows: 24, caller: OUTSIDE }),
    ).rejects.toThrow(`there's no live terminal ${terminal.id}`);
  });

  it('follows the size of the console that typed last (ADR-0032 point 2)', async () => {
    const { host, pipe } = await served();
    const terminal = fake(host);
    const a = await attachTerminal(pipe.address, {
      terminal: terminal.id,
      cols: 80,
      rows: 24,
      caller: OUTSIDE,
    });
    const seenA = watch(a);
    await seenA.saw('ready 80x24');
    // A second console before anyone typed: the terminal takes its size.
    const b = await attachTerminal(pipe.address, {
      terminal: terminal.id,
      cols: 100,
      rows: 30,
      caller: OUTSIDE,
    });
    expect(b.screen).toEqual(expect.objectContaining({ cols: 100, rows: 30 }));
    const seenB = watch(b);
    await until('a resized', () => seenA.sizes.some((s) => s.cols === 100 && s.rows === 30));
    await seenB.saw('size 100x30');
    // a types: the terminal follows a. The program hears of the new size and the keys in either
    // order, and Windows' pseudo-terminal sends only the last of two quick draws of a line.
    let mark = seenB.mark();
    a.input('x\r');
    await seenB.saw('you said: x');
    await seenB.sawSince(mark, /(size|line\(s\)) 80x24/);
    expect(seenB.sizes.at(-1)).toEqual({ cols: 80, rows: 24 });
    // b resizing doesn't move it while a typed last...
    b.resize({ cols: 120, rows: 40 });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(host.get(terminal.id)?.info()).toEqual(expect.objectContaining({ cols: 80, rows: 24 }));
    // ...until b types.
    mark = seenA.mark();
    b.input('y\r');
    await seenA.saw('you said: y');
    await seenA.sawSince(mark, /(size|line\(s\)) 120x40/);
    expect(seenA.sizes.at(-1)).toEqual({ cols: 120, rows: 40 });
    expect(seenA.denied).toEqual([]);
    await a.detach();
    await b.detach();
  });

  it("keeps an agent's terminal for watching only: nothing typed reaches it (ADR-0032 point 2)", async () => {
    const { host, pipe } = await served();
    const terminal = fake(host, { kind: 'run', labels: { run: 'r1' } });
    const watcher = await attachTerminal(pipe.address, {
      terminal: terminal.id,
      cols: 100,
      rows: 30,
      caller: OUTSIDE,
    });
    expect(watcher.typing).toBe(false);
    // Watching doesn't size the terminal.
    expect(watcher.screen).toEqual(expect.objectContaining({ cols: 80, rows: 24 }));
    const seen = watch(watcher);
    await seen.saw('ready');
    watcher.input('sneaky\r');
    watcher.resize({ cols: 50, rows: 10 });
    await until('the denial', () => seen.denied.length > 0);
    expect(seen.denied[0]).toContain('for watching only');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(seen.data).not.toContain('sneaky');
    expect(host.get(terminal.id)?.info()).toEqual(expect.objectContaining({ cols: 80, rows: 24 }));
    await watcher.detach();
  });

  it("refuses a caller inside a run a main session's terminal, by its token or its process tree (ADR-0023)", async () => {
    // A check run with its agent recorded; the "caller" walks up to that agent.
    const agentPid = 424_242;
    const agentStart = Date.now() - 10_000;
    const callerPid = 515_151;
    const chain = async (pid: number): Promise<ProcessInfo[]> =>
      pid === callerPid
        ? [
            { pid: callerPid, ppid: agentPid, startedAt: Date.now(), name: 'node' },
            { pid: agentPid, ppid: 1, startedAt: agentStart, name: 'agent' },
          ]
        : [{ pid, ppid: 1, startedAt: Date.now(), name: 'shell' }];
    const { ledger, host, pipe } = await served({ processChain: chain });
    const task = await ledger
      .as(localCaller())
      .createTask({ kind: 'check', title: 'check a/x', lane: 'a/x' });
    const run = await ledger.startRun({
      task: task.id,
      lane: 'a/x',
      kind: 'check',
      why: 'w',
      effort: 'low',
      pipe: pipe.address,
    });
    await ledger.recordProcess(run.id, 1, { pid: agentPid, startedAt: agentStart });
    const identity: RunIdentity = { run: run.id, task: task.id, runKind: 'check', turn: 1 };
    const { token } = await tokenForTurn(ledger, identity);

    const desk = fake(host);
    const agent = fake(host, { kind: 'run' });
    const inside = { pid: callerPid };
    const size = { cols: 80, rows: 24 };

    // The list says what each caller may do.
    const listed = await listTerminals(pipe.address, inside);
    expect(listed.on).toBe(true);
    expect(Object.fromEntries(listed.terminals.map((one) => [one.id, one.access]))).toEqual({
      [desk.id]: 'none',
      [agent.id]: 'watch',
    });
    const yours = await listTerminals(pipe.address, OUTSIDE);
    expect(Object.fromEntries(yours.terminals.map((one) => [one.id, one.access]))).toEqual({
      [desk.id]: 'type',
      [agent.id]: 'watch',
    });

    await expect(
      attachTerminal(pipe.address, { terminal: desk.id, ...size, caller: inside }),
    ).rejects.toThrow(`inside run ${run.id}`);
    await expect(
      attachTerminal(pipe.address, {
        terminal: desk.id,
        ...size,
        caller: { token, pid: process.pid },
      }),
    ).rejects.toThrow(`inside run ${run.id}`);
    // An unknown token is refused outright, never taken as you.
    await expect(
      attachTerminal(pipe.address, {
        terminal: desk.id,
        ...size,
        caller: { token: 'ant_not-a-token', pid: process.pid },
      }),
    ).rejects.toThrow("the run token isn't valid");
    const refusals = (await ledger.history({ type: CALL_EVENTS.refused })).filter(
      (row) => (row.body as { command?: string }).command === 'attach',
    );
    expect(refusals).toHaveLength(2);

    // Watching an agent's terminal from inside a run is fine.
    const watching = await attachTerminal(pipe.address, {
      terminal: agent.id,
      ...size,
      caller: inside,
    });
    expect(watching.typing).toBe(false);
    await watching.detach();
    // You, outside every run, attach and type.
    const you = await attachTerminal(pipe.address, { terminal: desk.id, ...size, caller: OUTSIDE });
    expect(you.typing).toBe(true);
    await you.detach();
  });

  it('keeps as much scrollback as `[ui] scrollback` says (ADR-0032 point 1)', async () => {
    const few = await served({ scrollback: 10 });
    const many = await served({ scrollback: 1_000 });
    const screens: string[][] = [];
    for (const { host, pipe } of [few, many]) {
      const terminal = fake(host, {}, ['60']);
      const attached = await attachTerminal(pipe.address, {
        terminal: terminal.id,
        cols: 80,
        rows: 24,
        caller: OUTSIDE,
      });
      await watch(attached).saw('ready');
      await attached.detach();
      // A console attaching now gets what the host kept.
      const later = await attachTerminal(pipe.address, {
        terminal: terminal.id,
        cols: 80,
        rows: 24,
        caller: OUTSIDE,
      });
      const lines = await render(later.screen.data, 80, 24);
      screens.push(lines.filter((line) => /^line \d+$/.test(line)));
      await later.detach();
    }
    const [kept, all] = screens;
    expect(all).toContain('line 1');
    expect(kept).not.toContain('line 1');
    expect(kept!.length).toBeLessThanOrEqual(10 + 24);
    expect(kept!.length).toBeLessThan(all!.length);
  });

  it('the daemon owns the host: a console finds it through the ledger, and stopping the daemon ends its terminals (FR-11.30, FR-17.01; ADR-0032 point 5)', async () => {
    const home = await folder();
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    cleanups.push(() => ledger.close());
    const settings: Settings = {
      ...DEFAULT_SETTINGS,
      runtime: 'native',
      daemon: { ...DEFAULT_SETTINGS.daemon, cycleMs: 600_000 },
    };
    const log: string[] = [];
    const modHost = new ModHost({ env: { ...process.env } });
    cleanups.push(() => modHost.stop());
    const daemon = await Daemon.start({
      home,
      homedir: homedir(),
      env: process.env,
      ledger,
      host: modHost,
      loader: new PartsLoader({ home }),
      settings: () => Promise.resolve(settings),
      log: (line) => log.push(line),
    });
    let stopped = false;
    cleanups.push(async () => {
      if (!stopped) await daemon.stop('the test ended');
    });
    expect(log).toEqual(expect.arrayContaining([expect.stringMatching(/^terminal host on: /)]));
    const terminal = fake(daemon.terminals);
    // The console's way in: the live daemon's pipe, from its `daemon.started` row.
    const pipe = (await ledger.daemon())?.pipe;
    expect(pipe).toBe(daemon.pipe.address);
    const listed = await listTerminals(pipe!, OUTSIDE);
    expect(listed.terminals.map((one) => one.id)).toEqual([terminal.id]);
    const attached = await attachTerminal(pipe!, {
      terminal: terminal.id,
      cols: 80,
      rows: 24,
      caller: OUTSIDE,
    });
    await watch(attached).saw('ready');
    const startedAt = (await startTimes([terminal.pid])).get(terminal.pid)!;
    await daemon.stop('the test stops it');
    stopped = true;
    const end = await attached.ended;
    expect(end.exit ?? end.why).toBeTruthy();
    await terminal.exited;
    expect(await isAlive({ pid: terminal.pid, startedAt })).toBe(false);
  });
});

describe("when the pseudo-terminal can't load (ADR-0032 point 4)", () => {
  it('the host is off with the reason, and opens nothing', async () => {
    const host = await TerminalHost.start({ loader: failing });
    expect(host.state).toEqual({ on: false, why: 'no binary for this machine (a test)' });
    expect(() => fake(host)).toThrow(AppError);
    expect(() => fake(host)).toThrow('the terminal host is off: no binary for this machine');
    const throwing = await TerminalHost.start({
      loader: () => Promise.reject(new Error('the binary is blocked')),
    });
    expect(throwing.state).toEqual({ on: false, why: 'the binary is blocked' });
  });

  it('consoles hear why: the list says off, an attach is refused', async () => {
    const { pipe } = await served({ loader: failing });
    expect(await listTerminals(pipe.address, OUTSIDE)).toEqual({
      on: false,
      why: 'no binary for this machine (a test)',
      terminals: [],
    });
    await expect(
      attachTerminal(pipe.address, { terminal: 'x', cols: 80, rows: 24, caller: OUTSIDE }),
    ).rejects.toThrow('the terminal host is off: no binary for this machine');
  });

  it('a pipe that serves no terminals refuses consoles', async () => {
    const home = await folder();
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    const pipe = await PipeServer.start({ ledger });
    cleanups.push(async () => {
      await pipe.stop();
      await ledger.close();
    });
    await expect(listTerminals(pipe.address, OUTSIDE)).rejects.toThrow(
      'this pipe serves no terminals',
    );
  });

  it("doctor says why, and that the UI shows an agent's log (FR-15.12)", async () => {
    expect(await checkTerminals(failing)).toEqual([
      expect.objectContaining({
        check: 'terminals',
        level: 'warning',
        message: expect.stringMatching(
          /terminal host can't load: no binary for this machine \(a test\).*shows an agent's log instead of its terminal/,
        ),
      }),
    ]);
    if (HAS_BINARY) {
      expect(await checkTerminals()).toEqual([
        expect.objectContaining({ check: 'terminals', level: 'ok' }),
      ]);
    }
  });

  it('the daemon starts anyway and logs why its terminal host is off', async () => {
    const home = await folder();
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    cleanups.push(() => ledger.close());
    const log: string[] = [];
    const modHost = new ModHost({ env: { ...process.env } });
    cleanups.push(() => modHost.stop());
    const daemon = await Daemon.start({
      home,
      homedir: homedir(),
      env: process.env,
      ledger,
      host: modHost,
      loader: new PartsLoader({ home }),
      settings: () =>
        Promise.resolve({
          ...DEFAULT_SETTINGS,
          runtime: 'native',
          daemon: { ...DEFAULT_SETTINGS.daemon, cycleMs: 600_000 },
        }),
      log: (line) => log.push(line),
      terminalKit: failing,
    });
    cleanups.push(() => daemon.stop('the test ended'));
    expect(log).toEqual(
      expect.arrayContaining([
        "terminal host off: no binary for this machine (a test); the UI shows an agent's log instead of its terminal",
      ]),
    );
    expect(daemon.terminals.state.on).toBe(false);
  });
});
