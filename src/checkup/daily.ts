// The daemon's part of the check-up: once a day the tools are asked for their models, beside the
// cycle, in a host of its own that counts nothing against an adapter; everything is looked over
// when a tool's models or lanes.toml's changed, or `every_days` passed. A change to a checked file
// in between only takes suggestions away.
import { ModHost } from '../host/client.js';
import { readLanes } from '../lanes/lanes-file.js';
import type { Ledger } from '../ledger/ledger.js';
import { LedgerGuard } from '../mods/guard.js';
import { PartsLoader } from '../mods/loader.js';
import { allowedEnvironment } from '../proc/env.js';
import type { Settings } from '../settings/settings.js';
import { askTools } from './ask.js';
import { DAY_MS } from './find.js';
import { readState } from './kept.js';
import { filesSignature, refresh, takeReports } from './run.js';

/** It first looks, and asks the tools, this long after the daemon started: starting comes first. */
export const FIRST_ASK_MS = 60_000;
/** The files are looked at this often. */
const EVERY_MS = 30_000;
/** A stop waits this long for a pass that runs. */
const STOP_WAIT_MS = 3_000;

export class CheckupWatch {
  private going: Promise<void> | undefined;
  private host: ModHost | undefined;
  private readonly stopping = new AbortController();
  private lastAt = 0;
  private readonly startedAt: number;

  constructor(
    private readonly deps: {
      ledger: Ledger;
      home: string;
      env: NodeJS.ProcessEnv;
      log: (line: string) => void;
    },
  ) {
    this.startedAt = Date.now();
  }

  /** Starts a pass beside the cycle, unless one runs. */
  tick(settings: Settings, now = Date.now()): void {
    if (this.going || this.stopping.signal.aborted || settings.checkup.everyDays === 0) return;
    if (now - this.startedAt < FIRST_ASK_MS || now - this.lastAt < EVERY_MS) return;
    this.lastAt = now;
    this.going = this.pass(settings, now)
      .catch((error: unknown) => {
        this.deps.log(
          `the check-up failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        this.going = undefined;
      });
  }

  async pass(settings: Settings, now = Date.now(), firstAskMs = FIRST_ASK_MS): Promise<void> {
    const { ledger, home, env } = this.deps;
    const state = await readState(ledger);
    const { file: lanes } = await readLanes(home);
    const stopped = (): boolean => this.stopping.signal.aborted;
    if (stopped()) return;
    let changed = false;
    const due = !(now - Date.parse(state.asked ?? '') < DAY_MS);
    if (due && now - this.startedAt >= firstAskMs && Object.keys(lanes.lanes).length > 0) {
      const host = new ModHost({
        env: allowedEnvironment(settings.runs.baseEnvironment, env),
        callTimeoutMs: settings.modifications.callTimeoutMs,
      });
      this.host = host;
      try {
        const loader = new PartsLoader({ home, guard: new LedgerGuard(ledger, home) });
        const reports = await askTools(loader, lanes, {
          host,
          env,
          baseEnvironment: settings.runs.baseEnvironment,
          signal: this.stopping.signal,
        });
        if (stopped()) return;
        changed = takeReports(state, reports);
        state.asked = new Date(now).toISOString();
      } finally {
        this.host = undefined;
        await host.stop();
      }
    }
    if (stopped()) return;
    const names = Object.keys(lanes.lanes).sort().join(' ');
    const all =
      changed ||
      state.at === undefined ||
      names !== state.names.join(' ') ||
      now - Date.parse(state.at) >= settings.checkup.everyDays * DAY_MS;
    const stale = filesSignature(home) !== state.files;
    if (!all && !stale && state.asked !== new Date(now).toISOString()) return;
    const before = state.list.length;
    const list = await refresh({ ledger, home, settings, now }, state, all);
    if (all && list.length > 0 && list.length !== before) {
      this.deps.log(`the check-up has ${list.length} suggestion(s)`);
    }
  }

  /** Cuts the tools' calls and waits a moment for the pass to end. */
  async stop(): Promise<void> {
    this.stopping.abort();
    await this.host?.stop();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.going,
      new Promise<void>((resolve) => (timer = setTimeout(resolve, STOP_WAIT_MS))),
    ]);
    clearTimeout(timer);
  }
}
