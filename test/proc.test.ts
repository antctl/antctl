// Phase 5: process liveness without native modules (FR-11.21; ADR-0028 "Leases"; P01 check 0.4).
import { describe, expect, it } from 'vitest';
import { systemProgram } from '../src/proc/env.js';
import {
  START_TIME_TOLERANCE_MS,
  isAlive,
  ownStartTime,
  parseLinuxBootTime,
  parseLinuxStat,
  parseMacStartTimes,
  parseWindowsStartTimes,
  startTimes,
  type ProcDeps,
} from '../src/proc/start-time.js';

interface Call {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv | undefined;
}

/** Fake OS: canned program output and files, and a record of what was run. */
function fakeOs(
  platform: NodeJS.Platform,
  output: { stdout?: string; files?: Record<string, string>; missingPids?: number[] } = {},
): { deps: ProcDeps; calls: Call[] } {
  const calls: Call[] = [];
  const deps: ProcDeps = {
    platform,
    run: async (file, args, env) => {
      calls.push({ file, args, env });
      return output.stdout ?? '';
    },
    readFile: async (file) => {
      const content = output.files?.[file];
      if (content === undefined)
        throw Object.assign(new Error(`ENOENT ${file}`), { code: 'ENOENT' });
      return content;
    },
    probe: (pid) => {
      if (output.missingPids?.includes(pid)) {
        throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      }
    },
  };
  return { deps, calls };
}

/** A /proc/<pid>/stat line whose field 22 (start time) is `ticks`. */
function linuxStat(pid: number, comm: string, state: string, ticks: number): string {
  const between = Array.from({ length: 18 }, (_, i) => String(i + 1)); // fields 4-21
  return `${pid} (${comm}) ${[state, ...between, String(ticks), '0', '0'].join(' ')}\n`;
}

describe('own start time', () => {
  it('is now minus uptime, fixed at the first call', () => {
    const own = ownStartTime();
    expect(Math.abs(own - (Date.now() - process.uptime() * 1000))).toBeLessThan(50);
    expect(ownStartTime()).toBe(own);
  });
});

describe('Windows: one batched PowerShell query', () => {
  it('asks for every pid in one call, without a shell, and reads Unix ms back', async () => {
    const { deps, calls } = fakeOs('win32', {
      stdout: '\r\n12 1765230946123\r\n34 1765230950000\r\nnoise\r\n',
    });
    const times = await startTimes([12, 34, 12, -1, 1.5, Number.NaN], deps);
    expect(times).toEqual(
      new Map([
        [12, 1765230946123],
        [34, 1765230950000],
      ]),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.file).toBe('powershell.exe');
    expect(calls[0]?.args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command']);
    expect(calls[0]?.args[3]).toContain(
      "Get-CimInstance Win32_Process -Filter 'ProcessId=12 OR ProcessId=34'",
    );
    expect(calls[0]?.args[3]).toContain('ToUnixTimeMilliseconds()');
  });

  it('spawns nothing for no pids, and leaves out a pid that is not running', async () => {
    const { deps, calls } = fakeOs('win32', { stdout: '' });
    expect(await startTimes([], deps)).toEqual(new Map());
    expect(calls).toHaveLength(0);
    expect(await startTimes([99999], deps)).toEqual(new Map());
    expect(parseWindowsStartTimes('7 100\n8 abc\n')).toEqual(new Map([[7, 100]]));
  });
});

describe('Linux: /proc/<pid>/stat and the boot time', () => {
  const procStat = 'cpu  1 2 3\nbtime 1765000000\nprocesses 99\n';

  it('adds clock ticks since boot to the boot time, even with ) and spaces in the name', async () => {
    const { deps, calls } = fakeOs('linux', {
      files: {
        '/proc/stat': procStat,
        '/proc/42/stat': linuxStat(42, 'my (odd) proc', 'S', 123_456),
      },
    });
    expect(await startTimes([42, 43], deps)).toEqual(new Map([[42, 1765000000_000 + 1_234_560]]));
    expect(calls).toHaveLength(0);
    expect(parseLinuxBootTime(procStat)).toBe(1765000000);
  });

  it('counts a zombie as not running', () => {
    expect(parseLinuxStat(linuxStat(5, 'gone', 'Z', 100), 1000)).toBeUndefined();
    expect(parseLinuxStat(linuxStat(5, 'here', 'R', 100), 1000)).toBe(1_001_000);
  });
});

describe('macOS: ps -o pid=,lstart=', () => {
  it('asks for every pid in one call in the C locale, and reads local times', async () => {
    const { deps, calls } = fakeOs('darwin', {
      stdout: '  123 Tue Dec  8 22:15:46 2026\n 4567 Wed Dec  9 01:02:03 2026\n',
    });
    const times = await startTimes([123, 4567], deps);
    expect(times).toEqual(
      new Map([
        [123, new Date(2026, 11, 8, 22, 15, 46).getTime()],
        [4567, new Date(2026, 11, 9, 1, 2, 3).getTime()],
      ]),
    );
    expect(calls[0]?.file).toBe('ps');
    expect(calls[0]?.args).toEqual(['-o', 'pid=,lstart=', '-p', '123,4567']);
    expect(calls[0]?.env?.LC_ALL).toBe('C');
    expect(parseMacStartTimes('12 not a date\n')).toEqual(new Map());
  });
});

describe('liveness: pid running and the same start time within ±2 s', () => {
  const started = 1_765_230_946_000;

  it('is alive within the tolerance and dead outside it', async () => {
    const { deps } = fakeOs('win32', { stdout: `77 ${started}\n` });
    expect(await isAlive({ pid: 77, startedAt: started + 150 }, deps)).toBe(true);
    expect(await isAlive({ pid: 77, startedAt: started - START_TIME_TOLERANCE_MS }, deps)).toBe(
      true,
    );
    // The same pid, started at another time: reused.
    expect(await isAlive({ pid: 77, startedAt: started + 2_500 }, deps)).toBe(false);
  });

  it('is dead without asking the OS when the pid does not exist', async () => {
    const { deps, calls } = fakeOs('win32', { stdout: `77 ${started}\n`, missingPids: [77] });
    expect(await isAlive({ pid: 77, startedAt: started }, deps)).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('is dead when the OS no longer lists the pid', async () => {
    const { deps } = fakeOs('darwin', { stdout: '' });
    expect(await isAlive({ pid: 88, startedAt: started }, deps)).toBe(false);
  });

  it('matches the OS for this process, on this machine', { timeout: 30_000 }, async () => {
    const os = (await startTimes([process.pid])).get(process.pid);
    expect(os).toBeDefined();
    expect(Math.abs(os! - ownStartTime())).toBeLessThanOrEqual(START_TIME_TOLERANCE_MS);
    expect(await isAlive({ pid: process.pid, startedAt: ownStartTime() })).toBe(true);
    expect(await isAlive({ pid: process.pid, startedAt: ownStartTime() - 60_000 })).toBe(false);
  });
});

it.runIf(process.platform === 'win32')("finds Windows' own programs from a full path only", () => {
  const usual = 'C:\\Windows\\System32\\clip.exe';
  for (const SystemRoot of ['', 'Windows', 'C:', '.\\Windows']) {
    expect(systemProgram('clip.exe', { SystemRoot, windir: 'C:\\Windows' })).toBe(usual);
    expect(systemProgram('clip.exe', { SystemRoot })).toBe(usual);
  }
  expect(systemProgram('clip.exe', { SystemRoot: 'D:\\Win' })).toBe('D:\\Win\\System32\\clip.exe');
});
