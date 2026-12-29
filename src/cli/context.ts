import type { Gh } from '../host-api/github.js';
import type { BrowserDriver } from '../browser/driver.js';
import type { BrowserTool, PinnedBrowser } from '../browser/pinned.js';
import type { Command } from 'commander';
import type { CredentialStore } from '../credentials/store.js';
import type { GitCheckDeps } from '../doctor/git.js';
import type { Home } from '../home/home.js';
import type { Ledger } from '../ledger/ledger.js';
import type { ProcessInfo } from '../proc/tree.js';
import type { Settings } from '../settings/settings.js';
import type { KitLoader } from '../terminals/kit.js';
import type { YourTerminal } from '../terminals/tty.js';
import type { Npm } from '../update/install.js';
import type { Caller } from './caller.js';
import type { ReadsSpec } from './help-table.js';

/** What a command talks to: output streams, environment and paths. Tests pass their own. */
export interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: NodeJS.ProcessEnv;
  cwd: string;
  homedir: string;
  /**
   * Calls `handler` when the command is asked to stop (Ctrl+C, SIGTERM) until the function it
   * returns is called; a command that starts runs ends them first (FR-11.11). None in most tests.
   */
  signals?: (handler: (signal: NodeJS.Signals) => void) => () => void;
  /**
   * This process's chain of parents (P05 point 0.2); the real one when absent. Tests fake it.
   */
  processChain?: () => Promise<ProcessInfo[]>;
  /** True when stdin and stdout are both a terminal (ADR-0009 §8); false when absent. */
  isTerminal?: boolean;
  /**
   * Your terminal's keyboard and screen, for attaching it to one of the daemon's terminals (a
   * desk, P12 phase 2); only when `isTerminal`.
   */
  terminal?: YourTerminal;
  /**
   * Starts the daemon detached, as the console does, for a command that queues work (`assign`, P19
   * point 13). Wired by `processIo()` for real runs; unset (a no-op) in the test helpers.
   */
  startDaemon?: (ctx: Context) => Promise<void>;
  /** Reads a link (`fleet apply -f https://…`); the real one unless a test gives its own. */
  fetch?: typeof fetch;
  /**
   * Opens `antctl ui <folder>` in a window of its own (P38 point 7, P46 point 5), for a session
   * that starts work with no UI open for its project; `session` is the one it starts for. Wired by
   * `processIo()` for real runs; unset (a no-op) in the test helpers.
   */
  openUi?: (ctx: Context, folder: string, session?: string) => Promise<void>;
  /** Reads one line you type, or undefined when none comes within `timeoutMs`. */
  readLine?: (timeoutMs: number) => Promise<string | undefined>;
  /** Reads stdin to its end (`plan --file -`). */
  readAll?: () => Promise<string>;
  /**
   * Reads one line you type without showing it (`credential set`, FR-07.04); undefined when it's
   * cancelled. Only in your terminal.
   */
  readSecret?: (prompt: string) => Promise<string | undefined>;
  /** Doctor's git checks (ADR-0013 §4): the real ones when absent. Tests give fakes. */
  gitChecks?: GitCheckDeps;
  /** The credentials store to use (ADR-0012): this machine's when absent. Tests give a fake. */
  credentialStore?: () => Promise<CredentialStore>;
  /** How `gh` runs for the remote host (ADR-0026): found on the PATH when absent. Tests fake it. */
  gh?: Gh;
  /** The pinned browser (ADR-0016 point 2): the app's own when absent. Tests give a fake. */
  browser?: BrowserTool;
  /** The app's examples folder (ADR-0031): its own when absent. Tests give another. */
  examplesDir?: string;
  /** The app's version: package.json's when absent. Tests give another to fake an update. */
  appVersion?: string;
  /** What `update` updates: npm and the app's own folder when absent. Tests fake both. */
  updates?: { npm: Npm; appDir: string };
  /** The app's built-in parts' folder (ADR-0010): its own when absent. Tests give another. */
  builtInDir?: string;
  /** Drives the pinned browser for the profile and its task copies (ADR-0016); tests give a fake. */
  browserDriver?: (browser: PinnedBrowser) => BrowserDriver;
  /** How the terminal host's packages load (ADR-0032): the real ones when absent. Tests fake it. */
  terminalKit?: KitLoader;
}

/** What every command gets when it runs. */
export interface Context {
  io: Io;
  home: Home;
  /** `--safe`: load only built-in parts. Recorded now; it matters once modifications load. */
  safe: boolean;
  /** `--json`: machine-readable output where a command lists things. */
  json: boolean;
  debug: boolean;
  /** Who is calling (ADR-0023), resolved when a command needs it. */
  caller: () => Caller;
  /**
   * Your settings file, read once per command; a broken file gives the defaults and a warning on
   * stderr (FR-15.04, ADR-0005).
   */
  settings: () => Promise<Settings>;
  /**
   * The daemon's open ledger as the caller, when the daemon runs a read command for it (P25):
   * `withReadLedger` and `withLedger` use it, and never open or close another.
   */
  ledger?: Ledger;
}

/**
 * A test on a command's parsed arguments and options, as `run` gets them (P12 phase 6): whether a
 * call with them is yours only, hard to undo, or needs your terminal.
 */
export type CommandTest<T> = (
  args: readonly unknown[],
  options: Readonly<Record<string, unknown>>,
) => T;

/**
 * What a command needs of your terminal beyond printing (FR-17.14; ADR-0033 point 3): `prompt`
 * when it may ask you something typed there (a hidden prompt, a typed confirmation code, a yes or
 * no, your editor), so the console hands the terminal over while it runs; `holds` when it keeps
 * the terminal until you stop it, so the console doesn't run it, and `hint` says what to do
 * instead.
 */
export type TerminalNeed = { kind: 'prompt' } | { kind: 'holds'; hint: string };

/** One `antctl` subcommand; each lives in its own file in src/cli/. */
export interface CommandSpec {
  name: string;
  summary: string;
  /** False only for commands that work without your colony (init, doctor). */
  needsHome: boolean;
  /** Adds the command's own arguments and options. */
  configure?: (command: Command) => void;
  /** Its own subcommands, e.g. `ledger verify`. */
  subcommands?: CommandSpec[];
  /**
   * Yours only (DESIGN A2 "Who is acting", FR-03.23): a run calling it is refused. A console key
   * from a view an agent changed last shows such a command and waits for Enter (FR-17.21). Where
   * the refusal depends on what it's about (a request to you, a goal someone else created), it's
   * declared yours whenever it may be.
   */
  yours?: boolean | CommandTest<boolean>;
  /**
   * Hard to undo (DESIGN A10 "Every action is a command", FR-17.15): a console key running it
   * shows the command and waits for Enter.
   */
  hardToUndo?: boolean | CommandTest<boolean>;
  /**
   * Only reads (ADR-0033 point 2): a call with these arguments changes nothing of yours and prints
   * what it read, so a console view may name it as a source; a view naming any other command
   * doesn't load (FR-17.18).
   */
  reads?: boolean | CommandTest<boolean>;
  /**
   * `reads` written as data, for the build's help table (the thin client decides from it without
   * loading the command, P25). Declared next to every function `reads` and the same logic; a
   * `reads` function without one counts as never a read there.
   */
  readsSpec?: ReadsSpec;
  /**
   * A read that answers everybody the same, but for what a project closed to some companies hides
   * (`ledger/visible.ts`): while no project is, the background helper answers it without finding out
   * who asks. Never on one that is about its caller, as `inbox` is.
   */
  sameForAll?: true;
  /** What it needs of your terminal; nothing beyond printing when absent. */
  terminal?: TerminalNeed | CommandTest<TerminalNeed | undefined>;
  /** `command` is the parsed command, for options its parent took (`ledger feed --since`). */
  run: (
    ctx: Context,
    args: unknown[],
    options: Record<string, unknown>,
    command?: Command,
  ) => Promise<void> | void;
}
