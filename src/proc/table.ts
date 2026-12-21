// The process table with CPU time (ADR-0021, FR-11.23; P06 point 0.20): one read of every process
// for the stuck watcher, with each one's parent, start time, CPU time so far and name, so it can
// tell a quiet agent (no child process, under 1% CPU) from one whose silent command is still
// working. Windows: one CIM query; Linux: `/proc/<pid>/stat` per process; macOS: one `ps`.
import { readdirSync } from 'node:fs';
import { parseLinuxBootTime, realDeps, type ProcDeps } from './start-time.js';

/** One process as the table has it. */
export interface ProcessRow {
  pid: number;
  ppid: number;
  /** Start time, Unix ms; 0 when the OS didn't say. */
  startedAt: number;
  /** CPU time used so far (user and system), ms. */
  cpuMs: number;
  /** The program's name as the OS gives it, e.g. `node.exe`. */
  name: string;
}

export type ProcessTable = ReadonlyMap<number, ProcessRow>;

/** Windows: every process, its CPU time in 100 ns units, fields split by `|`. */
export function windowsTableQuery(): string[] {
  const command =
    'Get-CimInstance Win32_Process | ForEach-Object ' +
    "{ '{0}|{1}|{2}|{3}|{4}' -f $_.ProcessId, $_.ParentProcessId, " +
    '([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(), ' +
    '([UInt64]$_.KernelModeTime + [UInt64]$_.UserModeTime), $_.Name }';
  return ['-NoProfile', '-NonInteractive', '-Command', command];
}

/** Parses `<pid>|<ppid>|<unix ms>|<cpu 100 ns>|<name>` lines. */
export function parseWindowsTable(stdout: string): Map<number, ProcessRow> {
  const table = new Map<number, ProcessRow>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\|(\d+)\|(-?\d*)\|(\d*)\|(.*?)\s*$/.exec(line);
    if (!match) continue;
    table.set(Number(match[1]), {
      pid: Number(match[1]),
      ppid: Number(match[2]),
      startedAt: Number(match[3] || 0),
      cpuMs: Number(match[4] || 0) / 10_000,
      name: match[5]!,
    });
  }
  return table;
}

/** Linux: `/proc/<pid>/stat`'s parent (4), user and system ticks (14, 15) and start ticks (22). */
export function parseLinuxStat(
  pid: number,
  stat: string,
  bootSeconds: number,
  ticksPerSecond = 100,
): ProcessRow | undefined {
  const open = stat.indexOf('(');
  const close = stat.lastIndexOf(')');
  if (open < 0 || close < open) return undefined;
  const fields = stat.slice(close + 2).split(' ');
  const field = (n: number): number => Number(fields[n - 3]);
  if (fields[0] === 'Z' || fields[0] === 'X') return undefined;
  return {
    pid,
    ppid: field(4),
    startedAt: bootSeconds * 1000 + Math.round((field(22) * 1000) / ticksPerSecond),
    cpuMs: ((field(14) + field(15)) * 1000) / ticksPerSecond,
    name: stat.slice(open + 1, close),
  };
}

/** macOS: `ps -A -o pid=,ppid=,time=,comm=`, the time as `[[dd-]hh:]mm:ss[.cc]`. */
export function parseMacTable(stdout: string): Map<number, ProcessRow> {
  const table = new Map<number, ProcessRow>();
  for (const line of stdout.split(/\r?\n/)) {
    const match =
      /^\s*(\d+)\s+(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)\s+(.*?)\s*$/.exec(line);
    if (!match) continue;
    const [days, hours, minutes, seconds] = [match[3], match[4], match[5], match[6]].map((part) =>
      Number(part ?? 0),
    );
    const comm = match[7]!;
    table.set(Number(match[1]), {
      pid: Number(match[1]),
      ppid: Number(match[2]),
      startedAt: 0,
      cpuMs: (((days! * 24 + hours!) * 60 + minutes!) * 60 + seconds!) * 1000,
      name: comm.slice(comm.lastIndexOf('/') + 1),
    });
  }
  return table;
}

/** Reads every process once. */
export async function readProcessTable(deps: ProcDeps = realDeps): Promise<ProcessTable> {
  switch (deps.platform) {
    case 'win32':
      return parseWindowsTable(await deps.run('powershell.exe', windowsTableQuery()));
    case 'darwin':
      return parseMacTable(await deps.run('ps', ['-A', '-o', 'pid=,ppid=,time=,comm=']));
    default: {
      const bootSeconds = parseLinuxBootTime(await deps.readFile('/proc/stat'));
      const table = new Map<number, ProcessRow>();
      for (const name of readdirSync('/proc')) {
        if (!/^\d+$/.test(name)) continue;
        const text = await deps.readFile(`/proc/${name}/stat`).catch(() => undefined);
        const row =
          text === undefined ? undefined : parseLinuxStat(Number(name), text, bootSeconds);
        if (row) table.set(row.pid, row);
      }
      return table;
    }
  }
}

/** Every process under `pid` in `table`; a reused pid (started before its parent) is left out. */
export function descendantsOf(table: ProcessTable, pid: number): ProcessRow[] {
  const children = new Map<number, ProcessRow[]>();
  for (const row of table.values()) {
    if (row.pid === row.ppid) continue;
    children.set(row.ppid, [...(children.get(row.ppid) ?? []), row]);
  }
  const out: ProcessRow[] = [];
  const seen = new Set<number>([pid]);
  const queue = [pid];
  while (queue.length > 0) {
    const parent = queue.shift()!;
    const parentStart = table.get(parent)?.startedAt ?? 0;
    for (const child of children.get(parent) ?? []) {
      if (seen.has(child.pid)) continue;
      if (parentStart > 0 && child.startedAt > 0 && child.startedAt < parentStart) continue;
      seen.add(child.pid);
      out.push(child);
      queue.push(child.pid);
    }
  }
  return out;
}

/** Programs that belong to a console, not work an agent started (Windows' console host). */
const CONSOLE_HELPERS = new Set(['conhost.exe', 'openconsole.exe']);

/** Programs that only start another: a shim's shell, looked through to the program it runs. */
const SHIMS = new Set(['cmd.exe']);

/**
 * The work under an agent process: the processes under it that aren't its console's helpers. A
 * shim (`cmd.exe` running a tool's `.cmd`) with one program under it is looked through, so the
 * tool itself is the agent and only what it starts counts as work.
 */
export function workUnder(table: ProcessTable, pid: number): { agent: number; work: ProcessRow[] } {
  const helper = (row: ProcessRow): boolean => CONSOLE_HELPERS.has(row.name.toLowerCase());
  let agent = pid;
  for (let depth = 0; depth < 4; depth++) {
    const row = table.get(agent);
    if (!row || !SHIMS.has(row.name.toLowerCase())) break;
    const children = descendantsOf(table, agent).filter(
      (child) => child.ppid === agent && !helper(child),
    );
    if (children.length !== 1) break;
    agent = children[0]!.pid;
  }
  return { agent, work: descendantsOf(table, agent).filter((row) => !helper(row)) };
}
