// Process liveness without native modules (ADR-0028 "Leases", P01 check 0.4): a pid is alive when
// it exists and its start time matches the one recorded, within ±2 s, since pids get reused.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { systemProgram } from './system-program.js';

/**
 * Two start times of the same process may differ by this much: a process's own estimate is up to
 * 0.2 s later than the OS's on Windows, macOS truncates to the second, and Linux's boot time is
 * whole seconds.
 */
export const START_TIME_TOLERANCE_MS = 2_000;

/**
 * How long an OS query may take before it counts as failed. Generous: on a loaded Windows machine
 * one Windows PowerShell process query can take over 15 s, and a failed one fails the command.
 */
const QUERY_TIMEOUT_MS = 60_000;

let ownStart: number | undefined;

/** This process's start time, in Unix ms, from its own clock (fixed at the first call). */
export function ownStartTime(): number {
  ownStart ??= Math.round(Date.now() - process.uptime() * 1000);
  return ownStart;
}

/** What the OS queries use; tests replace them to fake each OS's output. */
export interface ProcDeps {
  platform: NodeJS.Platform;
  /** Runs a program without a shell and returns its stdout. */
  run: (file: string, args: string[], env?: NodeJS.ProcessEnv) => Promise<string>;
  readFile: (file: string) => Promise<string>;
  /** `process.kill(pid, 0)`: throws ESRCH when there's no such process. */
  probe: (pid: number) => void;
}

function runProgram(file: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      systemProgram(file),
      args,
      { encoding: 'utf8', windowsHide: true, timeout: QUERY_TIMEOUT_MS, env: env ?? process.env },
      (error, stdout) => {
        // `ps` exits 1 when some pid isn't running but still prints the others.
        if (error && !(typeof error.code === 'number' && error.code === 1 && file === 'ps')) {
          reject(error);
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

export const realDeps: ProcDeps = {
  platform: process.platform,
  run: runProgram,
  readFile: (file) => readFile(file, 'utf8'),
  probe: (pid) => void process.kill(pid, 0),
};

function validPids(pids: readonly number[]): number[] {
  return [...new Set(pids)].filter((pid) => Number.isSafeInteger(pid) && pid > 0);
}

/** Windows: one PowerShell call for every pid; times come back as Unix ms, so no locale parsing. */
export function windowsQuery(pids: readonly number[]): string[] {
  const filter = pids.map((pid) => `ProcessId=${pid}`).join(' OR ');
  const command =
    `Get-CimInstance Win32_Process -Filter '${filter}' | ForEach-Object ` +
    `{ '{0} {1}' -f $_.ProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }`;
  return ['-NoProfile', '-NonInteractive', '-Command', command];
}

/** Parses `<pid> <unix ms>` lines; a pid that isn't running is simply missing. */
export function parseWindowsStartTimes(stdout: string): Map<number, number> {
  const times = new Map<number, number>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(-?\d+)\s*$/.exec(line);
    if (match) times.set(Number(match[1]), Number(match[2]));
  }
  return times;
}

/**
 * Linux: `/proc/<pid>/stat` field 22 is the start in clock ticks since boot; `btime` in
 * `/proc/stat` is the boot time in Unix seconds. The command name (field 2) may hold spaces and
 * `)`, so fields are counted after the last `)`. Returns undefined for a zombie or dead process.
 */
export function parseLinuxStat(
  stat: string,
  bootSeconds: number,
  ticksPerSecond = 100,
): number | undefined {
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const state = fields[0];
  const ticks = Number(fields[22 - 3]);
  if (state === 'Z' || state === 'X' || !Number.isFinite(ticks)) return undefined;
  return bootSeconds * 1000 + Math.round((ticks * 1000) / ticksPerSecond);
}

export function parseLinuxBootTime(procStat: string): number {
  const match = /^btime (\d+)$/m.exec(procStat);
  if (!match) throw new Error('no btime line in /proc/stat');
  return Number(match[1]);
}

/** macOS: `ps -o pid=,lstart=` prints `  123 Tue Dec  8 22:15:46 2026` in local time (C locale). */
export function parseMacStartTimes(stdout: string): Map<number, number> {
  const times = new Map<number, number>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\S.*\S)\s*$/.exec(line);
    if (!match) continue;
    const time = new Date(match[2]!).getTime();
    if (Number.isFinite(time)) times.set(Number(match[1]), time);
  }
  return times;
}

/**
 * Start times read in this process, kept for `keepStartTimes`' time (P16 phase 7): asking Windows
 * or macOS starts a new process each time (about half a second on Windows), and the console asks
 * on every read of what it shows. Off unless a long-lived process (the console) turns it on.
 */
const kept = new Map<number, { time: number; at: number }>();
let keepMs = 0;

/**
 * Keeps each pid's start time for `ms` in this process: a pid still running within that time is
 * taken to be the same process (a pid reused that fast is not expected).
 */
export function keepStartTimes(ms: number): void {
  keepMs = ms;
  if (ms <= 0) kept.clear();
}

/** Seeds the in-process start-time cache from a full process-table read (P18 phase 1, R06 B1). */
export function seedStartTimes(entries: Iterable<readonly [number, number]>): void {
  if (keepMs <= 0) return;
  const at = Date.now();
  for (const [pid, time] of entries) {
    if (Number.isSafeInteger(pid) && pid > 0 && Number.isFinite(time)) {
      kept.set(pid, { time, at });
    }
  }
}

/** The OS's start time (Unix ms) of each running pid; pids that aren't running are left out. */
export async function startTimes(
  pids: readonly number[],
  deps: ProcDeps = realDeps,
): Promise<Map<number, number>> {
  const wanted = validPids(pids);
  if (wanted.length === 0) return new Map();
  if (keepMs <= 0 || deps !== realDeps) return readStartTimes(wanted, deps);
  const now = Date.now();
  const out = new Map<number, number>();
  const missing = wanted.filter((pid) => {
    const one = kept.get(pid);
    if (one === undefined || now - one.at > keepMs) return true;
    out.set(pid, one.time);
    return false;
  });
  if (missing.length > 0) {
    const read = await readStartTimes(missing, deps);
    for (const pid of missing) {
      const time = read.get(pid);
      if (time === undefined) kept.delete(pid);
      else {
        kept.set(pid, { time, at: now });
        out.set(pid, time);
      }
    }
  }
  return out;
}

async function readStartTimes(wanted: number[], deps: ProcDeps): Promise<Map<number, number>> {
  switch (deps.platform) {
    case 'win32':
      return parseWindowsStartTimes(await deps.run('powershell.exe', windowsQuery(wanted)));
    case 'darwin':
      return parseMacStartTimes(
        await deps.run('ps', ['-o', 'pid=,lstart=', '-p', wanted.join(',')], {
          ...process.env,
          LC_ALL: 'C',
        }),
      );
    default: {
      const boot = parseLinuxBootTime(await deps.readFile('/proc/stat'));
      const times = new Map<number, number>();
      for (const pid of wanted) {
        const stat = await deps.readFile(`/proc/${pid}/stat`).catch(() => undefined);
        const time = stat === undefined ? undefined : parseLinuxStat(stat, boot);
        if (time !== undefined) times.set(pid, time);
      }
      return times;
    }
  }
}

/** A process as a lease records it. */
export interface ProcessId {
  pid: number;
  /** Start time, Unix ms. */
  startedAt: number;
}

/** True when `pid` exists (it may belong to another user). */
function pidExists(pid: number, deps: ProcDeps): boolean {
  try {
    deps.probe(pid);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Alive means the pid is running and started at the recorded time, within ±2 s (ADR-0028). */
export async function isAlive(process_: ProcessId, deps: ProcDeps = realDeps): Promise<boolean> {
  const { pid, startedAt } = process_;
  if (pid === process.pid && deps === realDeps) {
    return Math.abs(ownStartTime() - startedAt) <= START_TIME_TOLERANCE_MS;
  }
  if (!Number.isSafeInteger(pid) || pid <= 0 || !pidExists(pid, deps)) return false;
  const actual = (await startTimes([pid], deps)).get(pid);
  return actual !== undefined && Math.abs(actual - startedAt) <= START_TIME_TOLERANCE_MS;
}
