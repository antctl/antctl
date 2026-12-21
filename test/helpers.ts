import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach } from 'vitest';
import { ENV_PREFIX } from '../src/name.js';
import { isAlive, startTimes, type ProcessId } from '../src/proc/start-time.js';

export const REPO_DIR = fileURLToPath(new URL('..', import.meta.url));
export const BIN = path.join(REPO_DIR, 'dist', 'bin.js');

/** How much a test's own time limits stretch on a slower machine, as vitest.config.ts's do. */
export const TIMEOUT_SCALE = Number(process.env[`${ENV_PREFIX}TEST_TIMEOUT_SCALE`]) || 1;

const made: string[] = [];
afterEach(() => {
  // Windows can hold a dead process's files a moment longer: retry a busy folder, and defer any
  // still-locked folder to afterAll rather than flaking an already-passed test.
  for (const dir of made.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY')) {
        kept.push(dir);
      } else {
        throw error;
      }
    }
  }
});

/** Folders kept until the test file ends (`keepMadeForFile`). */
const kept: string[] = [];
afterAll(() => {
  for (const dir of kept.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
    } catch {
      // Best-effort cleanup of deferred Windows temp dirs.
    }
  }
});

/**
 * Keeps every folder made so far until the test file ends instead of the test, e.g. a folder a
 * `beforeAll` seeds for every test of the file.
 */
export function keepMadeForFile(): void {
  kept.push(...made.splice(0));
}

/** A fresh empty folder, removed after the test. */
export function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'antctl-test-'));
  made.push(dir);
  return dir;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs a Node script (by default the built `antctl` entry) as its own process. */
export function runNode(
  args: string[],
  options: { env?: NodeJS.ProcessEnv; node?: string; nodeArgs?: string[]; script?: string } = {},
): RunResult {
  const result = spawnSync(
    options.node ?? process.execPath,
    [...(options.nodeArgs ?? []), options.script ?? BIN, ...args],
    { env: options.env ?? process.env, encoding: 'utf8' },
  );
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** This process's environment with `overrides` set, replacing any key that differs only in case (Windows). */
export function envWith(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const names = new Set(Object.keys(overrides).map((name) => name.toLowerCase()));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !names.has(name.toLowerCase())),
  );
  return { ...env, ...overrides };
}

/**
 * `env` with the agent tools out of reach: PATH holds only Node's folder and the system's, and
 * the known install places point at an empty folder. For tests that run doctor or init through the
 * real entry without starting the real tools (those are in real-tools.test.ts).
 */
export function withoutAgentTools(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const empty = tempDir();
  const system =
    process.platform === 'win32'
      ? (() => {
          const root = env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows';
          return [
            path.join(root, 'System32'),
            root,
            path.join(root, 'System32', 'WindowsPowerShell', 'v1.0'),
          ];
        })()
      : ['/usr/bin', '/bin'];
  const names = new Set(['path', 'localappdata']);
  const kept = Object.fromEntries(
    Object.entries(env).filter(([name]) => !names.has(name.toLowerCase())),
  );
  return {
    ...kept,
    PATH: [path.dirname(process.execPath), ...system].join(path.delimiter),
    LOCALAPPDATA: empty,
  };
}

/** True while a process with `pid` exists (it may be another one that reused the pid). */
function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The processes `pids` as they run now: each with its start time (none for one not running). */
export async function identify(pids: readonly number[]): Promise<ProcessId[]> {
  const known = await startTimes(pids);
  return pids.map((pid) => ({ pid, startedAt: known.get(pid) ?? Number.NaN }));
}

/**
 * Waits up to `ms` until none of `processes` runs; returns the pids still running. A full test
 * run starts so many processes that Windows soon gives a dead one's pid to another, so a pid still
 * there is checked against the start time `identify` read.
 */
export async function processesGone(
  processes: readonly ProcessId[],
  ms = 15_000,
): Promise<number[]> {
  const until = Date.now() + ms;
  let checked = Date.now();
  for (;;) {
    let left = processes.filter((one) => pidExists(one.pid));
    if (left.length > 0 && Date.now() - checked > 1_000) {
      checked = Date.now();
      const still: ProcessId[] = [];
      for (const one of left) {
        if (Number.isFinite(one.startedAt) && (await isAlive(one))) still.push(one);
      }
      left = still;
    }
    if (left.length === 0 || Date.now() > until) return left.map((one) => one.pid);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
