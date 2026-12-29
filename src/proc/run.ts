// The shared spawn helper (ADR-0003, ADR-0020): a real program and an argument array, never a
// shell; stdin written then closed; output collected up to a cap; a time limit that stops the whole
// process tree.
import { spawn } from 'node:child_process';
import { killTree } from './kill.js';

export interface RunOptions {
  program: string;
  args: readonly string[];
  /** The whole environment: the program gets nothing else. */
  env: Record<string, string>;
  cwd: string;
  /** Written to stdin, which is then closed; without it stdin is closed at once. */
  stdin?: string;
  timeoutMs: number;
  /** Output kept per stream; the rest is dropped (default 16 MB). */
  maxOutputBytes?: number;
  /** When aborted, the program and what it started are killed, as at the time limit. */
  signal?: AbortSignal;
}

export interface RunResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Why the program couldn't be started. */
  error?: string;
  ms: number;
}

const DEFAULT_MAX_OUTPUT = 16 * 1024 * 1024;

export function runProgram(options: RunOptions): Promise<RunResult> {
  const started = performance.now();
  const max = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
  const group = process.platform !== 'win32';
  return new Promise((resolve) => {
    const child = spawn(options.program, [...options.args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // Its own process group off Windows, so a time limit stops everything it started.
      detached: group,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      if (outBytes < max) out.push(chunk.subarray(0, max - outBytes));
      outBytes += chunk.length;
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (errBytes < max) err.push(chunk.subarray(0, max - errBytes));
      errBytes += chunk.length;
    });
    let timedOut = false;
    let startError: string | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) void killTree(child.pid, { group });
    }, options.timeoutMs);
    const cut = (): void => {
      clearTimeout(timer);
      if (child.pid !== undefined) void killTree(child.pid, { group });
    };
    if (options.signal?.aborted) cut();
    else options.signal?.addEventListener('abort', cut, { once: true });
    child.on('error', (error) => {
      startError = error.message;
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', cut);
      const result: RunResult = {
        code,
        signal,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        timedOut,
        ms: Math.round(performance.now() - started),
      };
      if (startError !== undefined) result.error = startError;
      resolve(result);
    });
    // A program that exits without reading its input closes the pipe; that's not an error here.
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.stdin ?? '');
  });
}
