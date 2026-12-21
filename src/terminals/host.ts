// The terminal host (ADR-0032; FR-11.30, FR-17.01–FR-17.03): the daemon owns live terminals. Each
// runs one program, started with an argument array and never through a shell (ADR-0003), in a
// pseudo-terminal, with a headless emulator keeping its screen and scrollback (`[console]
// scrollback`), so a console that attaches gets the current screen at once and then its output as
// it comes. Several consoles may attach to one terminal; the terminal's size follows the console
// that typed last. A terminal is a main session's (`desk`) or a run's (`run`), with labels; who may
// attach and type is decided by the pipe that serves consoles (`serve.ts`), not here. A terminal
// lives until its program exits or it's killed; the daemon stopping kills them all (ADR-0032
// point 5).
import { AppError } from '../errors.js';
import { uuidv7 } from '../ledger/ids.js';
import { killTree } from '../proc/kill.js';
import { DEFAULT_SETTINGS } from '../settings/settings.js';
import { loadTerminalKit, type KitLoader, type KitLoad, type PtyProcess } from './kit.js';
import type { Emulator, TerminalKit } from './kit.js';

/** A main session's terminal, or an agent run's (ADR-0032 point 2). */
export const TERMINAL_KINDS = ['desk', 'run'] as const;
export type TerminalKind = (typeof TERMINAL_KINDS)[number];

/** The largest size a terminal takes, either way. */
export const MAX_TERMINAL_SIZE = 1000;

/** The terminal type programs are told (`TERM`). */
export const TERM_NAME = 'xterm-256color';

/** How long a killed program has to exit before its whole tree is ended. */
const KILL_GRACE_MS = 2_000;
/** How long a kill waits for the exit at most; then the terminal counts as ended anyway. */
const KILL_WAIT_MS = 10_000;
/** After the program exits, its last output may still be on its way (Windows' pseudo-terminal). */
const EXIT_DRAIN_MS = 100;

export interface TerminalSize {
  cols: number;
  rows: number;
}

/** What starts a terminal. */
export interface OpenTerminal extends TerminalSize {
  /** The program and its arguments; never a shell command line (ADR-0003). */
  argv: readonly string[];
  cwd: string;
  /** The program's whole environment; nothing else is added but `TERM`. */
  env: NodeJS.ProcessEnv;
  kind: TerminalKind;
  labels?: Readonly<Record<string, string>>;
}

/** How a terminal's program ended: its exit code, or the signal that ended it. */
export interface TerminalExit {
  code: number | null;
  signal: number | null;
}

/** A terminal as listed. */
export interface TerminalInfo extends TerminalSize {
  id: string;
  kind: TerminalKind;
  labels: Record<string, string>;
  /** The program's name as started (the first of its arguments). */
  program: string;
  pid: number;
  startedAt: string;
  /** Consoles attached now. */
  attached: number;
}

/** Where an attached console's part of the terminal goes. */
export interface Viewer {
  /** The current screen and scrollback, serialized; first, once. */
  screen(data: string, size: TerminalSize): void;
  /** Output as it comes, after the screen. */
  output(data: string): void;
  /** The terminal took a new size. */
  resized(size: TerminalSize): void;
  /** The program ended; nothing comes after this. */
  exited(exit: TerminalExit): void;
}

/** One console attached to a terminal. */
export interface Attachment {
  /** True when it may type (and so resize); false for watching only. */
  readonly typing: boolean;
  /** Sends what was typed to the program; the terminal takes this console's size first. */
  input(data: string): void;
  /** This console's new size; the terminal takes it when this console typed last. */
  resize(size: TerminalSize): void;
  detach(): void;
}

/** Whether the host works here, and if not, why (ADR-0032 point 4). */
export type HostState = { on: true; describe: string } | { on: false; why: string };

function validSize(size: TerminalSize): TerminalSize {
  const clamp = (n: number) => Math.min(MAX_TERMINAL_SIZE, Math.max(1, Math.floor(n)));
  if (!Number.isFinite(size.cols) || !Number.isFinite(size.rows)) {
    throw new AppError(`a terminal's size must be numbers, not ${size.cols}×${size.rows}`);
  }
  return { cols: clamp(size.cols), rows: clamp(size.rows) };
}

class Attached implements Attachment {
  /** Output that came while its screen was being made; sent right after it. */
  pending: string[] | undefined = [];
  detached = false;
  constructor(
    private readonly terminal: HostedTerminal,
    readonly viewer: Viewer,
    readonly typing: boolean,
    public size: TerminalSize,
  ) {}
  input(data: string): void {
    this.terminal.typed(this, data);
  }
  resize(size: TerminalSize): void {
    this.terminal.resizedBy(this, size);
  }
  detach(): void {
    this.terminal.detach(this);
  }
}

/** One live terminal in the host. */
export class HostedTerminal {
  readonly id = uuidv7();
  readonly startedAt = new Date().toISOString();
  readonly labels: Record<string, string>;
  /** Resolves once the program has ended and every attached console was told. */
  readonly exited: Promise<TerminalExit>;
  private resolveExit!: (exit: TerminalExit) => void;
  private readonly attached = new Set<Attached>();
  /** The console that typed last: the terminal follows its size. */
  private lastTyper: Attached | undefined;
  private size: TerminalSize;
  private ended: TerminalExit | undefined;
  private ending = false;
  private readonly typedListeners = new Set<(data: string) => void>();

  constructor(
    private readonly pty: PtyProcess,
    private readonly emulator: Emulator,
    private readonly serialize: () => string,
    readonly kind: TerminalKind,
    readonly program: string,
    size: TerminalSize,
    labels: Readonly<Record<string, string>>,
    private readonly gone: (terminal: HostedTerminal) => void,
  ) {
    this.size = size;
    this.labels = { ...labels };
    this.exited = new Promise((resolve) => (this.resolveExit = resolve));
    pty.onData((data) => this.received(data));
    pty.onExit(({ exitCode, signal }) => this.programEnded(exitCode, signal ?? null));
  }

  /** The program's pid; 0 until it has started (Windows tells it a moment later). */
  get pid(): number {
    return this.pty.pid > 0 ? this.pty.pid : 0;
  }

  /** True once the program has ended. */
  get done(): boolean {
    return this.ended !== undefined || this.ending;
  }

  info(): TerminalInfo {
    return {
      id: this.id,
      kind: this.kind,
      labels: { ...this.labels },
      program: this.program,
      pid: this.pid,
      startedAt: this.startedAt,
      attached: this.attached.size,
      ...this.size,
    };
  }

  /**
   * Attaches a console of `size`: it gets the current screen, then the output as it comes. When it
   * may type and no console that typed is attached, the terminal takes its size first.
   */
  attach(viewer: Viewer, options: TerminalSize & { typing: boolean }): Attachment {
    if (this.done) throw new AppError(`terminal ${this.id} has ended`);
    const one = new Attached(this, viewer, options.typing, validSize(options));
    this.attached.add(one);
    if (one.typing && !this.driver(one)) this.apply(one.size);
    // The screen once everything received so far is parsed; what comes meanwhile waits for it.
    this.emulator.write('', () => {
      if (one.detached || one.pending === undefined) return;
      const waiting = one.pending;
      one.pending = undefined;
      one.viewer.screen(this.serialize(), { ...this.size });
      for (const data of waiting) one.viewer.output(data);
    });
    return one;
  }

  /** The console the terminal's size follows: the one that typed last, if still attached. */
  private driver(except?: Attached): Attached | undefined {
    if (this.lastTyper && !this.lastTyper.detached && this.lastTyper !== except) {
      return this.lastTyper;
    }
    return undefined;
  }

  typed(one: Attached, data: string): void {
    if (one.detached) throw new AppError('this console is no longer attached');
    if (!one.typing) {
      throw new AppError(`terminal ${this.id} is for watching only: nothing typed reaches it`);
    }
    if (this.done) return;
    this.lastTyper = one;
    this.apply(one.size);
    this.pty.write(data);
    for (const listener of this.typedListeners) listener(data);
  }

  /** Calls `listener` with what a console types, after it's sent to the program; returns how to stop. */
  onTyped(listener: (data: string) => void): () => void {
    this.typedListeners.add(listener);
    return () => {
      this.typedListeners.delete(listener);
    };
  }

  resizedBy(one: Attached, size: TerminalSize): void {
    if (one.detached) return;
    one.size = validSize(size);
    if (!one.typing) return;
    const driver = this.driver();
    if (driver === one || driver === undefined) this.apply(one.size);
  }

  detach(one: Attached): void {
    one.detached = true;
    one.pending = undefined;
    this.attached.delete(one);
    if (this.lastTyper === one) this.lastTyper = undefined;
  }

  /** Ends the program with everything it started; resolves with how it ended. */
  async kill(): Promise<TerminalExit> {
    if (!this.done) {
      // On Windows, closing the pseudo-terminal first can hold the daemon's whole process while
      // the program's tree winds down: its tree is ended first, the pseudo-terminal released once
      // it has exited (or after the grace, if it hasn't).
      const treeFirst = process.platform === 'win32' && this.pid > 0;
      const closePty = (): void => {
        try {
          this.pty.kill();
        } catch {
          // Already gone.
        }
      };
      if (treeFirst) void killTree(this.pid, { group: false });
      else closePty();
      const timer = setTimeout(() => {
        if (treeFirst) closePty();
        // A pid of 0 is a program not started yet, never one to end.
        else if (this.pid > 0) void killTree(this.pid, { group: process.platform !== 'win32' });
      }, KILL_GRACE_MS);
      const late = setTimeout(() => this.programEnded(null, null), KILL_WAIT_MS);
      void this.exited.finally(() => {
        clearTimeout(timer);
        clearTimeout(late);
      });
    }
    return this.exited;
  }

  private apply(size: TerminalSize): void {
    if (this.done || (size.cols === this.size.cols && size.rows === this.size.rows)) return;
    this.size = { ...size };
    try {
      this.pty.resize(size.cols, size.rows);
    } catch {
      // The program ended meanwhile.
    }
    this.emulator.resize(size.cols, size.rows);
    // A console still waiting for its screen gets the size with it.
    for (const one of this.attached) if (!one.pending) one.viewer.resized({ ...size });
  }

  private received(data: string): void {
    if (this.ended) return;
    this.emulator.write(data);
    for (const one of this.attached) {
      if (one.pending) one.pending.push(data);
      else one.viewer.output(data);
    }
  }

  private programEnded(code: number | null, signal: number | null): void {
    if (this.ending || this.ended) return;
    this.ending = true;
    setTimeout(() => {
      // Everything received is parsed, and each screen being made is sent, before the end.
      this.emulator.write('', () => {
        const exit: TerminalExit = { code, signal: signal === 0 ? null : signal };
        this.ended = exit;
        for (const one of [...this.attached]) {
          this.detach(one);
          one.viewer.exited(exit);
        }
        this.emulator.dispose();
        // Windows keeps the pseudo-terminal's handles until it's told; elsewhere it's done.
        if (process.platform === 'win32') {
          try {
            this.pty.kill();
          } catch {
            // Already released.
          }
        }
        this.gone(this);
        this.resolveExit(exit);
      });
    }, EXIT_DRAIN_MS);
  }
}

/** The daemon's terminals (ADR-0032). */
export class TerminalHost {
  private readonly terminals = new Map<string, HostedTerminal>();
  private closing = false;

  private constructor(
    private readonly load: KitLoad,
    private readonly scrollback: () => number,
  ) {}

  /**
   * Loads the pseudo-terminal and the emulator; when they can't load the host is off, says why,
   * and refuses to open terminals, and everything else goes on.
   */
  static async start(
    options: { loader?: KitLoader; scrollback?: () => number } = {},
  ): Promise<TerminalHost> {
    let load: KitLoad;
    try {
      load = await (options.loader ?? loadTerminalKit)();
    } catch (error) {
      load = { on: false, why: error instanceof Error ? error.message : String(error) };
    }
    return new TerminalHost(load, options.scrollback ?? (() => DEFAULT_SETTINGS.ui.scrollback));
  }

  get state(): HostState {
    return this.load.on ? { on: true, describe: this.load.kit.describe } : this.load;
  }

  private get kit(): TerminalKit {
    if (!this.load.on) throw new AppError(`the terminal host is off: ${this.load.why}`);
    return this.load.kit;
  }

  /** Starts `spec.argv` in a new terminal. */
  open(spec: OpenTerminal): HostedTerminal {
    const kit = this.kit;
    if (this.closing) throw new AppError('the terminal host is closing');
    const [program, ...args] = spec.argv;
    if (program === undefined || program === '') {
      throw new AppError('a terminal needs a program to run');
    }
    const size = validSize(spec);
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(spec.env)) {
      if (value !== undefined) env[name] = value;
    }
    env.TERM = TERM_NAME;
    let pty: PtyProcess;
    try {
      pty = kit.spawn(program, args, { name: TERM_NAME, ...size, cwd: spec.cwd, env });
    } catch (error) {
      throw new AppError(
        `couldn't start ${program} in a terminal: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const { emulator, serialize } = kit.emulator({
      ...size,
      scrollback: Math.max(0, Math.floor(this.scrollback())),
    });
    const terminal = new HostedTerminal(
      pty,
      emulator,
      serialize,
      spec.kind,
      program,
      size,
      spec.labels ?? {},
      (done) => this.terminals.delete(done.id),
    );
    this.terminals.set(terminal.id, terminal);
    return terminal;
  }

  get(id: string): HostedTerminal | undefined {
    return this.terminals.get(id);
  }

  list(): TerminalInfo[] {
    return [...this.terminals.values()].map((terminal) => terminal.info());
  }

  /** Kills terminal `id`; undefined when there's none. */
  async kill(id: string): Promise<TerminalExit | undefined> {
    return this.terminals.get(id)?.kill();
  }

  /** Kills every terminal (the daemon stopping, ADR-0032 point 5); none opens after this. */
  async close(): Promise<void> {
    this.closing = true;
    await Promise.all([...this.terminals.values()].map((terminal) => terminal.kill()));
  }
}
