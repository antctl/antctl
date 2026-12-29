// A process's chain of parents without native modules (ADR-0023 §4, ADR-0009 §7–8, P05 point 0.2):
// each parent with its pid, start time and program name, so a call without a run token can be
// matched to a run's agent process, and the typed confirmation can tell an agent tool above it.
// Windows: one CIM query of every process; Linux: `/proc/<pid>/stat` per parent, and its `cmdline`
// where the name there is only its main thread's; macOS: one `ps` of
// every process. The walk ends at a parent that started after its child: its pid was reused, so it
// isn't the real parent.
//
// Git Bash and other MSYS2 or Cygwin shells break the Windows chain: when one of their programs
// execs another of theirs (bash running a `#!/bin/sh` script, `env -u X cmd`), the new Windows
// process's parent is the one that exec'd, which exits at once. Their own process table keeps the
// real parent, so where the Windows chain stops at a missing parent of such a program, the walk
// asks that shell's own `ps` and goes on from the parent it names for the nearest process in the
// chain it knows (a stub it keeps for a Windows program isn't in its table; the program is).
import { existsSync } from 'node:fs';
import path from 'node:path';
import { envValue } from './env.js';
import { parseLinuxBootTime, realDeps, seedStartTimes, type ProcDeps } from './start-time.js';

/**
 * What a runtime names its main thread; Linux then gives that as the program's name: `MainThread` on
 * Node 24, `node-MainThread` on Node 26.
 */
const MAIN_THREAD = /MainThread$/;

/**
 * Linux: the program's name, and the script it runs, from `/proc/<pid>/cmdline` (its arguments, each
 * ended by a NUL). Undefined when it says nothing.
 */
export function parseLinuxCommand(cmdline: string): { name: string; script?: string } | undefined {
  const [program, first] = cmdline.split('\0');
  const name = path.posix.basename((program ?? '').trim());
  if (name === '') return undefined;
  const script = first && !first.startsWith('-') ? path.posix.basename(first) : '';
  return script === '' ? { name } : { name, script };
}

/** One process in a chain. */
export interface ProcessInfo {
  pid: number;
  /** Its parent's pid; 0 when it has none. */
  ppid: number;
  /** Start time, Unix ms. */
  startedAt: number;
  /** The program's name as the OS gives it, e.g. `node.exe`, `claude`. */
  name: string;
  /** The program's file, where the OS tells it (Windows). */
  path?: string;
  /** The file name of the script a runtime runs, e.g. `codex` for `node /usr/bin/codex` (Linux). */
  script?: string;
  /** The whole command line of a runtime such as node, whose name doesn't tell the tool (Windows). */
  commandLine?: string;
}

/** Programs that run other programs or scripts, so their name tells nothing of an agent tool. */
const RUNTIMES = /^(?:node|bun|deno|pythonw?[\d.]*)$/i;
const SHELLS = /^(?:cmd|powershell|pwsh|bash|sh|zsh|fish)$/i;

/** True for a runtime's or a shell's program name. */
export function runsOthers(name: string): boolean {
  const plain = programName(name);
  return RUNTIMES.test(plain) || SHELLS.test(plain);
}

/** The longest chain walked; a real one is a dozen at most. */
const MAX_DEPTH = 64;

/**
 * Windows: every process in one query, times as Unix ms, fields split by `|`, which no file name
 * holds. A runtime's command line comes last.
 */
export function windowsTreeQuery(): string[] {
  const command =
    'Get-CimInstance Win32_Process | ForEach-Object ' +
    "{ $line = ''; if ($_.Name -match '^(node|bun|deno|pythonw?[0-9.]*)\\.exe$') " +
    "{ $line = $_.CommandLine -replace '[\\r\\n]+', ' ' }; " +
    "'{0}|{1}|{2}|{3}|{4}|{5}' -f $_.ProcessId, $_.ParentProcessId, " +
    '([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(), $_.Name, $_.ExecutablePath, $line }';
  return ['-NoProfile', '-NonInteractive', '-Command', command];
}

/** Parses `<pid>|<ppid>|<unix ms>|<name>|<path>|<command line>` lines; a line without a start time is skipped. */
export function parseWindowsTree(stdout: string): Map<number, ProcessInfo> {
  const table = new Map<number, ProcessInfo>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\|(\d+)\|(-?\d+)\|([^|]*)\|([^|]*?)\s*(?:\|(.*))?$/.exec(line);
    if (!match) continue;
    const info: ProcessInfo = {
      pid: Number(match[1]),
      ppid: Number(match[2]),
      startedAt: Number(match[3]),
      name: match[4]!,
    };
    if (match[5]) info.path = match[5];
    const commandLine = match[6]?.trim();
    if (commandLine) info.commandLine = commandLine;
    table.set(info.pid, info);
  }
  return table;
}

/**
 * An MSYS2 or Cygwin `ps -l` (`PID PPID PGID WINPID TTY UID STIME COMMAND`, a status letter
 * first on some lines): each Windows pid's own pid and parent, by Windows pid and by own pid.
 */
export function parseMsysPs(stdout: string): {
  byWinpid: Map<number, { pid: number; ppid: number }>;
  winpidOf: Map<number, number>;
} {
  const byWinpid = new Map<number, { pid: number; ppid: number }>();
  const winpidOf = new Map<number, number>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*[A-Z]?\s+(\d+)\s+(\d+)\s+\d+\s+(\d+)\s/.exec(` ${line}`);
    if (!match) continue;
    const pid = Number(match[1]);
    const winpid = Number(match[3]);
    byWinpid.set(winpid, { pid, ppid: Number(match[2]) });
    winpidOf.set(pid, winpid);
  }
  return { byWinpid, winpidOf };
}

/** The `ps` of the MSYS2 or Cygwin install `program` belongs to; undefined for any other. */
function msysPs(program: string | undefined): string | undefined {
  if (!program) return undefined;
  const dir = path.win32.dirname(program);
  const runtime = ['msys-2.0.dll', 'cygwin1.dll'].some((dll) => existsSync(path.join(dir, dll)));
  const ps = path.join(dir, 'ps.exe');
  return runtime && existsSync(ps) ? ps : undefined;
}

/**
 * Where the `ps` of the shell in `env` may lie, as programs beside it. Git for Windows starts its
 * shell through `Git\\bin\\bash.exe`, which `SHELL` then names, or a script's shell with `EXEPATH` only;
 * the shell itself and its `ps` are in `Git\\usr\\bin`.
 */
function shellPrograms(env: NodeJS.ProcessEnv): string[] {
  const { dirname, isAbsolute, join } = path.win32;
  const shell = envValue(env, 'SHELL');
  const dirs = [shell && dirname(shell), envValue(env, 'EXEPATH')].filter(
    (dir): dir is string => dir !== undefined && isAbsolute(dir),
  );
  return dirs.flatMap((dir) =>
    [[], ['usr', 'bin'], ['..', 'usr', 'bin']].map((at) => join(dir, ...at, 'bash.exe')),
  );
}

/**
 * The Git Bash (or other MSYS2 or Cygwin) shell that process `pid` was started from, by its Windows
 * pid; undefined outside one. npm's start script for such a shell is a process of its own for each
 * command, so the parent Windows names is another one every time, and gone right after. The shell's
 * own `ps` names the real one, without the list of every Windows process.
 */
export async function msysShell(
  env: NodeJS.ProcessEnv,
  pid: number = process.pid,
  deps: ProcDeps = realDeps,
  findPs: (program: string | undefined) => string | undefined = msysPs,
): Promise<number | undefined> {
  if (deps.platform !== 'win32') return undefined;
  let ps: string | undefined;
  for (const program of shellPrograms(env)) if ((ps = findPs(program)) !== undefined) break;
  if (ps === undefined) return undefined;
  const { byWinpid, winpidOf } = parseMsysPs(await deps.run(ps, ['-l']).catch(() => ''));
  const own = byWinpid.get(pid);
  return own === undefined || own.ppid <= 1 ? undefined : winpidOf.get(own.ppid);
}

/**
 * macOS: `ps -A -o pid=,ppid=,lstart=,comm=` prints `  123     1 Tue Dec  8 22:15:46 2026 /path/x`
 * in local time (C locale); the start is five words, and the program's path the rest.
 */
export function parseMacTree(stdout: string): Map<number, ProcessInfo> {
  const table = new Map<number, ProcessInfo>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d+)\s+(.*?)\s*$/.exec(
      line,
    );
    if (!match) continue;
    const startedAt = new Date(match[3]!).getTime();
    if (!Number.isFinite(startedAt)) continue;
    const comm = match[4]!;
    table.set(Number(match[1]), {
      pid: Number(match[1]),
      ppid: Number(match[2]),
      startedAt,
      name: comm.slice(comm.lastIndexOf('/') + 1),
    });
  }
  return table;
}

/**
 * Linux: `/proc/<pid>/stat` gives the parent (field 4) and the start in clock ticks since boot
 * (field 22); the name is between the first `(` and the last `)`. Undefined for a zombie.
 */
export function parseLinuxProc(
  pid: number,
  stat: string,
  bootSeconds: number,
  ticksPerSecond = 100,
): ProcessInfo | undefined {
  const open = stat.indexOf('(');
  const close = stat.lastIndexOf(')');
  if (open < 0 || close < open) return undefined;
  const fields = stat.slice(close + 2).split(' ');
  const state = fields[0];
  const ppid = Number(fields[1]);
  const ticks = Number(fields[22 - 3]);
  if (state === 'Z' || state === 'X' || !Number.isFinite(ticks) || !Number.isFinite(ppid)) {
    return undefined;
  }
  return {
    pid,
    ppid,
    startedAt: bootSeconds * 1000 + Math.round((ticks * 1000) / ticksPerSecond),
    name: stat.slice(open + 1, close),
  };
}

/**
 * Walks from `pid` up through `lookup`, stopping at a missing parent (unless `bridge` names the
 * real one) or a reused pid.
 */
async function walk(
  pid: number,
  lookup: (pid: number) => Promise<ProcessInfo | undefined>,
  bridge?: (chain: readonly ProcessInfo[]) => Promise<ProcessInfo | undefined>,
): Promise<ProcessInfo[]> {
  const chain: ProcessInfo[] = [];
  const seen = new Set<number>();
  let current = await lookup(pid);
  while (current && chain.length < MAX_DEPTH && !seen.has(current.pid)) {
    chain.push(current);
    seen.add(current.pid);
    if (current.ppid <= 0 || current.ppid === current.pid) break;
    const parent = (await lookup(current.ppid)) ?? (await bridge?.(chain));
    // A parent that started after its child isn't its parent: the pid was reused.
    if (!parent || parent.startedAt > current.startedAt) break;
    current = parent;
  }
  return chain;
}

/**
 * The chain from `pid` up: `pid` itself first, then its parent, and so on. A pid that isn't
 * running gives an empty chain.
 */
export async function processChain(
  pid: number = process.pid,
  deps: ProcDeps = realDeps,
  findPs: (program: string | undefined) => string | undefined = msysPs,
): Promise<ProcessInfo[]> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return [];
  switch (deps.platform) {
    case 'win32': {
      const table = parseWindowsTree(await deps.run('powershell.exe', windowsTreeQuery()));
      if (deps === realDeps) {
        seedStartTimes([...table.values()].map((one) => [one.pid, one.startedAt] as const));
      }
      const tables = new Map<string, ReturnType<typeof parseMsysPs>>();
      const bridge = async (chain: readonly ProcessInfo[]): Promise<ProcessInfo | undefined> => {
        const orphan = chain.at(-1)!;
        const ps = findPs(orphan.path);
        if (!ps) return undefined;
        if (!tables.has(ps)) {
          tables.set(ps, parseMsysPs(await deps.run(ps, ['-l']).catch(() => '')));
        }
        const { byWinpid, winpidOf } = tables.get(ps)!;
        const inChain = new Set(chain.map((info) => info.pid));
        // The nearest process the shell knows, from the orphan down.
        for (const info of [...chain].reverse()) {
          const own = byWinpid.get(info.pid);
          if (!own) continue;
          const parent = own.ppid > 1 ? winpidOf.get(own.ppid) : undefined;
          if (parent === undefined || inChain.has(parent)) return undefined;
          return table.get(parent);
        }
        return undefined;
      };
      return walk(pid, async (id) => table.get(id), bridge);
    }
    case 'darwin': {
      const table = parseMacTree(
        await deps.run('ps', ['-A', '-o', 'pid=,ppid=,lstart=,comm='], {
          ...process.env,
          LC_ALL: 'C',
        }),
      );
      if (deps === realDeps) {
        seedStartTimes([...table.values()].map((one) => [one.pid, one.startedAt] as const));
      }
      return walk(pid, async (id) => table.get(id));
    }
    default: {
      const bootSeconds = parseLinuxBootTime(await deps.readFile('/proc/stat'));
      return walk(pid, async (id) => {
        const text = await deps.readFile(`/proc/${id}/stat`).catch(() => undefined);
        const info = text === undefined ? undefined : parseLinuxProc(id, text, bootSeconds);
        if (info === undefined || !MAIN_THREAD.test(info.name)) return info;
        const cmdline = await deps.readFile(`/proc/${id}/cmdline`).catch(() => '');
        return { ...info, ...parseLinuxCommand(cmdline) };
      });
    }
  }
}

let ownChain: Promise<ProcessInfo[]> | undefined;

/** Waits before each retry of a failed read of this process's chain (R05 M5). */
export const CHAIN_RETRY_MS: readonly number[] = [250, 1000];

/**
 * `read`, tried again after each of `waits` when it fails or finds no chain at all (the process
 * list can fail to come back while a machine is busy, e.g. a CIM query timing out); the last
 * failure is thrown.
 */
export async function withRetries(
  read: () => Promise<ProcessInfo[]>,
  waits: readonly number[] = CHAIN_RETRY_MS,
): Promise<ProcessInfo[]> {
  let last: unknown;
  for (let attempt = 0; attempt <= waits.length; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, waits[attempt - 1]));
    try {
      const chain = await read();
      if (chain.length > 0) return chain;
      last = new Error("this process wasn't in the list of processes");
    } catch (error) {
      last = error;
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

/**
 * This process's chain, read once per call of `antctl` (P05 point 0.2), with retries. A read that
 * failed in the end isn't kept, so the next call (e.g. the console's next refresh) reads it again
 * (R05 M5).
 */
export function ownProcessChain(): Promise<ProcessInfo[]> {
  if (ownChain) return ownChain;
  const reading = withRetries(() => processChain(process.pid));
  ownChain = reading;
  reading.catch(() => {
    if (ownChain === reading) ownChain = undefined;
  });
  return reading;
}

/** A program name compared without its extension and, on Windows, its case. */
export function programName(name: string, platform: NodeJS.Platform = process.platform): string {
  const base = name.replace(/\.(exe|cmd|bat|com|ps1)$/i, '');
  return platform === 'win32' ? base.toLowerCase() : base;
}
