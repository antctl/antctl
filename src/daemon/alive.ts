// Whether a colony's daemon is alive (P25 point 6): a `ping` over the pipe named in its daemon
// file, with a short deadline, instead of a process-table walk (about 450-500 ms on Windows).
// Only when the ledger records a daemon holder and the ping fails does the old process check run,
// so a daemon from an older build (no daemon file) is still seen and a colony that never started
// one skips the walk.
import { setTimeout as sleep } from 'node:timers/promises';
import type { Context } from '../cli/context.js';
import type { Ledger } from '../ledger/ledger.js';
import { NO_AUTO_DAEMON_ENV } from '../name.js';
import { pingPipe } from '../pipe/raw.js';
import { readDaemonFile } from './daemon-file.js';

/** How long the connection and the answer may each take. */
export const PING_MS = 100;

/** How long one that is stopping is waited for: it usually ends within about 3 seconds. */
const STOPPING_MS = 5_000;

export interface DaemonAlive {
  alive: boolean;
  pid?: number;
  /** How it was found: the pipe answered, the process check saw it, or there is nothing to check. */
  via: 'ping' | 'process' | 'none';
}

/** The ledger calls the process fallback needs. */
type HolderLedger = Pick<Ledger, 'daemon' | 'holderAlive'>;

/**
 * Whether the daemon of the colony in `colonyDir` is alive. A pong from the file's pipe is enough.
 * Without one, and only when `ledger` records a daemon holder, the holder's process is checked. One
 * that stops takes its file away first and gives its place back last: with `stoppingMs` it is looked
 * at again for that long, for a caller that would start another.
 */
export async function daemonAlive(
  colonyDir: string,
  ledger?: HolderLedger,
  { stoppingMs = 0 }: { stoppingMs?: number } = {},
): Promise<DaemonAlive> {
  for (const until = Date.now() + stoppingMs; ; await sleep(100)) {
    const file = readDaemonFile(colonyDir);
    if (file) {
      const pong = await pingPipe(file.pipe, { connectMs: PING_MS, answerMs: PING_MS });
      if (pong) return { alive: true, pid: pong.pid, via: 'ping' };
    }
    const daemon = await ledger?.daemon();
    if (!daemon || !ledger) return { alive: false, via: 'none' };
    if (!(await ledger.holderAlive(daemon.holder))) return { alive: false, via: 'process' };
    if (file || Date.now() >= until) {
      return { alive: true, pid: daemon.holder.pid, via: 'process' };
    }
  }
}

/**
 * Whether the background helper runs, asked for new work that it starts. One that is just stopping
 * won't start it, so it is waited for where another can be started after it.
 */
export async function helperRuns(ctx: Context, ledger: Ledger): Promise<boolean> {
  const starts = ctx.io.startDaemon !== undefined && !ctx.io.env[NO_AUTO_DAEMON_ENV];
  return (await daemonAlive(ctx.home.dir, ledger, starts ? { stoppingMs: STOPPING_MS } : {})).alive;
}
