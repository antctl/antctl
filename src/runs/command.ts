// Running a command antctl was given as text: a flow's `cmd` step (P26 point 7) and the check of one
// job (`assign --check`, P71 point 3). It runs through the platform's shell from a small script file (a
// program and an argument array, never a shell option); its output is kept, and a stop or the time
// limit ends it with everything it started.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { COMMAND } from '../name.js';
import { killTree } from '../proc/kill.js';

/** Output kept in memory from the command, in bytes: the tail past this is what failures show. */
const KEEP_BYTES = 256 * 1024;
/** How often, at most, the output so far is written while the command runs. */
const LIVE_EVERY_MS = 500;

/** How long the output of a command that is over may still come, before it is taken as it is. */
const LAST_OUTPUT_MS = 2000;

/** The program and arguments that run a script with the platform's shell. */
function shellCommand(script: string, env: NodeJS.ProcessEnv): { program: string; args: string[] } {
  return process.platform === 'win32'
    ? { program: env['ComSpec'] ?? env['COMSPEC'] ?? 'cmd.exe', args: ['/d', '/c', script] }
    : { program: '/bin/sh', args: [script] };
}

/** The text a script file holds: the step's command, as the platform's shell reads it. */
export function scriptText(command: string): string {
  return process.platform === 'win32' ? `@echo off\r\n${command}\r\n` : `${command}\n`;
}

/** What running the command gave. */
export interface Ran {
  /** The exit code, or none when it didn't start or was killed. */
  code: number | undefined;
  output: string;
  /** Why it didn't run to an exit, when it didn't. */
  error?: string;
}

/**
 * Runs `script` with `cwd` and `env`, collecting stdout and stderr (their last `KEEP_BYTES`), until
 * it exits or `signal` aborts, which ends it with everything it started. While it runs, `onOutput`
 * is given what it printed so far, when something new came. Something it left running in the
 * background holds its output open: a stopped command doesn't wait for that, and neither does one with
 * `leave` once it has exited.
 */
export function runScript(
  script: string,
  cwd: string,
  env: Record<string, string>,
  signal: AbortSignal | undefined,
  onOutput: (output: string) => void,
  options: { leave?: boolean; onStart?: (pid: number, startedAt: number) => void } = {},
): Promise<Ran> {
  const { program, args } = shellCommand(script, process.env);
  const group = process.platform !== 'win32';
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(program, args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: group,
      });
    } catch (error) {
      resolve({
        code: undefined,
        output: '',
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const chunks: Buffer[] = [];
    let kept = 0;
    let fresh = false;
    const keep = (chunk: Buffer): void => {
      chunks.push(chunk);
      kept += chunk.length;
      fresh = true;
      while (kept > KEEP_BYTES && chunks.length > 1) kept -= chunks.shift()!.length;
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const live = setInterval(() => {
      if (!fresh) return;
      fresh = false;
      try {
        onOutput(Buffer.concat(chunks).toString('utf8'));
      } catch {
        // Only for watching: the step goes on, and the next output tries again.
        fresh = true;
      }
    }, LIVE_EVERY_MS);
    if (child.pid !== undefined) options.onStart?.(child.pid, Date.now());
    let startError: string | undefined;
    let exited: number | null | undefined;
    let over = false;
    let last: NodeJS.Timeout | undefined;
    const finish = (code: number | null): void => {
      if (over) return;
      over = true;
      signal?.removeEventListener('abort', stop);
      clearInterval(live);
      clearTimeout(last);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({
        // One that didn't start closes with the system's error number, which is no exit code.
        code: startError === undefined ? (code ?? undefined) : undefined,
        output: Buffer.concat(chunks).toString('utf8'),
        ...(startError === undefined ? {} : { error: startError }),
      });
    };
    const finishSoon = (): void => {
      last ??= setTimeout(() => finish(exited ?? null), LAST_OUTPUT_MS);
    };
    const stop = (): void => {
      // On Windows a process id that is over may be another program's by now; a group's id is not.
      if (child.pid !== undefined && (exited === undefined || group)) {
        void killTree(child.pid, { group });
      }
      finishSoon();
    };
    if (signal?.aborted) stop();
    signal?.addEventListener('abort', stop, { once: true });
    child.on('error', (error) => {
      startError = error.message;
    });
    child.on('exit', (code) => {
      exited = code;
      if (options.leave || signal?.aborted) finishSoon();
    });
    child.on('close', finish);
  });
}

/** What a job's check gave. */
export interface CheckRan extends Ran {
  /** It ran past its time limit and was stopped. */
  timedOut: boolean;
}

/** Runs `command` in `cwd` until it exits, `signal` aborts or `timeoutMs` is over. */
export async function runCheckCommand(
  command: string,
  options: {
    cwd: string;
    env: Record<string, string>;
    signal: AbortSignal;
    timeoutMs: number;
    /** Given its process id and start time (Unix ms) as it starts. */
    onStart?: (pid: number, startedAt: number) => void;
  },
): Promise<CheckRan> {
  const temp = mkdtempSync(path.join(tmpdir(), `${COMMAND}-check-`));
  const limit = AbortSignal.timeout(options.timeoutMs);
  try {
    const script = path.join(temp, process.platform === 'win32' ? 'check.cmd' : 'check.sh');
    writeFileSync(script, scriptText(command), 'utf8');
    const signal = AbortSignal.any([options.signal, limit]);
    const ran = await runScript(script, options.cwd, options.env, signal, () => {}, {
      leave: true,
      ...(options.onStart ? { onStart: options.onStart } : {}),
    });
    return { ...ran, timedOut: limit.aborted && !options.signal.aborted };
  } finally {
    try {
      rmSync(temp, { recursive: true, force: true });
    } catch {
      // A file still held by what the check started: the temporary folder is cleaned by the OS.
    }
  }
}
