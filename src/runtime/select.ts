// Choosing the runtime (ADR-0019; P07 point 0.3): `runtime` in the settings file is `auto`,
// `native`, or a terminal manager by name (v1: `herdr`). `auto` uses Herdr when `hc` is on the PATH
// and its core runs, and native otherwise; antctl never starts, stops or restarts a core. With
// `herdr` and no core running, nothing starts in it: the pick says why, and the dispatcher, `check`
// and `init` wait or skip. Each serving process picks once per run, at the run's start, through one
// `Runtimes`, which holds the one Herdr client its terminal-manager runs share. Under `auto`, a
// run whose terminal Herdr leaves unanswered starts natively instead (`nativeFallback`).
import type { Ledger } from '../ledger/ledger.js';
import type { Settings } from '../settings/settings.js';
import { HerdrClient, HerdrError } from './herdr/client.js';
import { detectHerdr, type HerdrFound } from './herdr/detect.js';
import { HerdrRuntime, type TerminalCleared } from './herdr/runtime.js';
import type { RuntimeName, RuntimeSetting } from './names.js';
import { NATIVE, type Runtime } from './runtime.js';
import type { ResolvedProgram } from '../proc/resolve.js';

/** A runtime picked, with why; none when the one asked for can't start runs now. */
export interface RuntimeChoice {
  name: RuntimeName | null;
  why: string;
}

/** The line `check`, `init` and the dispatcher give when a forced terminal manager isn't running. */
export const NOT_RUNNING = 'terminal manager not running';

/** Which runtime `setting` picks now, with why, given what `find` says of Herdr. */
export async function chooseRuntime(
  setting: RuntimeSetting,
  find: () => Promise<HerdrFound>,
): Promise<RuntimeChoice> {
  if (setting === 'native') return { name: 'native', why: 'runtime = "native"' };
  const found = await find();
  if (setting === 'herdr') {
    if (!found.installed) {
      return { name: null, why: `${NOT_RUNNING}: runtime = "herdr", but hc isn't on the PATH` };
    }
    if (!found.core.running) {
      return {
        name: null,
        why: `${NOT_RUNNING}: runtime = "herdr", but Herdr's core isn't running (${found.core.why})`,
      };
    }
    return { name: 'herdr', why: `runtime = "herdr"; Herdr ${found.core.version}'s core runs` };
  }
  if (!found.installed) return { name: 'native', why: "auto: hc isn't on the PATH" };
  if (!found.core.running) {
    return { name: 'native', why: `auto: Herdr is installed, but its core isn't running` };
  }
  return { name: 'herdr', why: `auto: Herdr ${found.core.version}'s core runs` };
}

/**
 * Why a run whose start failed with `error` starts natively instead, in words; none when it fails
 * as it is: any error but Herdr not answering, or a setting that demands Herdr.
 */
export function nativeFallback(setting: RuntimeSetting, error: unknown): string | undefined {
  if (setting === 'herdr' || !(error instanceof HerdrError)) return undefined;
  if (error.kind !== 'timeout' && error.kind !== 'cut-off') return undefined;
  return `${setting}: Herdr didn't start this run's terminal (${error.message}), so it runs natively`;
}

/** Builds the Herdr runtime on a client (tests give a stand-in). */
export type HerdrRuntimeFactory = (client: HerdrClient, settings: Settings) => Runtime;

/** The Herdr runtime, with your extra labels. */
export const herdrRuntime: HerdrRuntimeFactory = (client, settings) =>
  new HerdrRuntime(client, { labels: settings.terminalManager.labels });

export interface RuntimesOptions {
  /** The serving process's environment, whose PATH `hc` is found on. */
  env: NodeJS.ProcessEnv;
  /** Finds Herdr; the real `detectHerdr` by default (tests fake it). */
  detect?: (env: NodeJS.ProcessEnv) => Promise<HerdrFound>;
  herdr?: HerdrRuntimeFactory;
}

/** A runtime picked: the runtime to start the run in, or none, with why. */
export interface RuntimePick {
  runtime: Runtime | null;
  why: string;
}

/** A serving process's runtimes: picks one per run, and holds the Herdr client they share. */
export class Runtimes {
  private client: { program: ResolvedProgram; client: HerdrClient } | undefined;
  /** The last look at Herdr that found its core running. */
  private seen: HerdrFound | undefined;

  constructor(private readonly options: RuntimesOptions) {}

  /** True while a connection to Herdr's core is open, so asking it starts no program. */
  get connected(): boolean {
    return this.client?.client.connected !== undefined;
  }

  /**
   * Herdr now. While the connection to its core is open nothing is asked: the core runs, or the
   * connection would be gone (its `hc connect` exits with the core). Otherwise `hc` is asked.
   */
  private async find(): Promise<HerdrFound> {
    const hello = this.client?.client.connected;
    const seen = this.seen;
    if (hello && seen?.installed && seen.core.running) {
      return { ...seen, core: { ...seen.core, version: hello.version, id: hello.core.id } };
    }
    const found = await (this.options.detect ?? detectHerdr)(this.options.env);
    this.seen = found.installed && found.core.running ? found : undefined;
    return found;
  }

  /** The runtime a run starting now gets under `settings` (P07 point 0.3). */
  async pick(settings: Settings): Promise<RuntimePick> {
    let found: HerdrFound | undefined;
    const choice = await chooseRuntime(settings.runtime, async () => {
      found = await this.find();
      return found;
    });
    if (choice.name === null) return { runtime: null, why: choice.why };
    if (choice.name === 'native') return { runtime: NATIVE, why: choice.why };
    // Herdr was found, or it wouldn't be picked.
    if (!found?.installed) return { runtime: null, why: choice.why };
    const make = this.options.herdr ?? herdrRuntime;
    return { runtime: make(await this.clientFor(found.program), settings), why: choice.why };
  }

  /**
   * The Herdr client when its core runs (P42 point 4: typing into the main session's terminal);
   * undefined when `hc` isn't there or no core runs. Never starts a core.
   */
  async herdrClient(): Promise<HerdrClient | undefined> {
    const found = await this.find();
    if (!found.installed || !found.core.running) return undefined;
    return this.clientFor(found.program);
  }

  /** The one Herdr client, for `program`. */
  private async clientFor(program: ResolvedProgram): Promise<HerdrClient> {
    if (this.client?.program.program !== program.program) {
      await this.client?.client.close();
      this.client = { program, client: new HerdrClient({ program, env: this.options.env }) };
    }
    return this.client.client;
  }

  /**
   * This folder's terminals reconciled with the ledger (FR-11.12, P07 point 0.7) when Herdr's core
   * runs, whatever `runtime` says, so terminals left from an earlier setting are cleaned up too;
   * `ended` are the runs just ended `interrupted`. Never starts a core.
   */
  async reconcileTerminals(
    ledger: Ledger,
    home: string,
    ended: ReadonlySet<string> = new Set(),
  ): Promise<TerminalCleared[]> {
    const found = await this.find();
    if (!found.installed || !found.core.running) return [];
    const client = await this.clientFor(found.program);
    return new HerdrRuntime(client, { labels: [] }).reconcile(ledger, home, ended);
  }

  /**
   * Removes this folder's finished terminals whose task is final (P07 point 0.7), while the
   * terminal manager is connected; the terminals removed. Never opens a connection: that would
   * start a program each time, and could start a core you closed.
   */
  async tidy(ledger: Ledger, home: string): Promise<string[]> {
    if (!this.client || !this.connected) return [];
    return new HerdrRuntime(this.client.client, { labels: [] }).tidy(ledger, home);
  }

  /** Closes the Herdr client, if one was opened. */
  async close(): Promise<void> {
    await this.client?.client.close();
    this.client = undefined;
  }
}
