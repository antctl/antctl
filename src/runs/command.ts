// Running a command antctl was given as text: a flow's `cmd` step (P26 point 7) and the check of one
// job (`assign --check`, P71 point 3). It runs through the platform's shell from a small script file (a
// program and an argument array, never a shell option); its output is kept, and a stop or the time
// limit ends it with everything it started.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { COMMAND } from '../name.js';
import { killTree } from '../proc/kill.js';
import { systemProgram } from '../proc/system-program.js';
import { splitCommand } from './script-lines.js';

/** Output kept in memory from the command, in bytes: the tail past this is what failures show. */
const KEEP_BYTES = 256 * 1024;
/** How often, at most, the output so far is written while the command runs. */
const LIVE_EVERY_MS = 500;

/** How long the output of a command that is over may still come, before it is taken as it is. */
const LAST_OUTPUT_MS = 2000;

/** The program and arguments that run a script with the platform's shell. */
function shellCommand(script: string, env: NodeJS.ProcessEnv): { program: string; args: string[] } {
  return process.platform === 'win32'
    ? {
        program: env['ComSpec'] ?? env['COMSPEC'] ?? systemProgram('cmd.exe', env),
        args: ['/d', '/c', script],
      }
    : { program: '/bin/sh', args: [script] };
}

/** The text a script file holds: the command, as the platform's shell reads it. */
function scriptText(command: string): string {
  return process.platform === 'win32' ? `@echo off\r\n${command}\r\n` : `${command}\n`;
}

/** A command written to be run. */
export interface Script {
  file: string;
  /** Why only the last line's exit counts, as before, when the lines couldn't be told apart. */
  asWritten?: string;
  /** After a run: the line it failed at, in words; none when that isn't known. */
  failedLine: () => string | undefined;
}

/**
 * Writes `command` into the folder `dir` as a script that stops at the first line that fails (P78
 * R5). On Windows each line is a batch file of its own, so a tool that is one itself (`npm`, `pnpm`)
 * comes back to the next line, and nothing in a line is read twice as `call` would.
 */
export function writeScript(dir: string, name: string, command: string): Script {
  const windows = process.platform === 'win32';
  const eol = windows ? '\r\n' : '\n';
  const file = path.join(dir, `${name}.${windows ? 'cmd' : 'sh'}`);
  const marker = path.join(dir, `${name}.failed`);
  const split = splitCommand(command, windows);
  if (split.kind !== 'units') {
    const whole = split.kind === 'whole';
    writeFileSync(file, scriptText(whole && !windows ? `set -e\n${command}` : command), 'utf8');
    return {
      file,
      ...(whole && windows ? { asWritten: split.why } : {}),
      failedLine: () => undefined,
    };
  }
  const { units, total } = split;
  const out = windows ? ['@echo off'] : ['set -e', '_line='];
  if (!windows) {
    // Written by the shell as it leaves: which command it was at. `$0` is the script, a full path.
    out.push(
      `trap 's=$?; [ "$s" -eq 0 ] || [ -z "$_line" ] || echo "$_line $s" >"\${0%/*}/${name}.failed"' EXIT`,
    );
  }
  for (const [at, unit] of units.entries()) {
    if (!windows) {
      out.push(`_line=${at}`, unit.text);
      if (unit.check === 'any' && at + 1 < units.length) {
        out.push('_s=$?; [ "$_s" -eq 0 ] || exit "$_s"');
      }
      continue;
    }
    // A last line nothing is read from stays in the script itself: its exit is the script's, as ever.
    if (unit.check === 'none' && at + 1 === units.length) {
      out.push(unit.text.replaceAll('\n', eol));
      continue;
    }
    const part = `${name}-${at + 1}.cmd`;
    writeFileSync(path.join(dir, part), scriptText(unit.text.replaceAll('\n', eol)), 'utf8');
    out.push(`call "%~dp0${part}"`);
    if (unit.check !== 'none') {
      const failed = unit.check === 'any' ? 'not "%errorlevel%"=="0"' : 'not errorlevel 0';
      out.push(
        `if ${failed} (>"%~dp0${name}.failed" echo ${at} %errorlevel%& exit /b %errorlevel%)`,
      );
    }
    if (unit.clear) out.push('(call )');
  }
  writeFileSync(file, `${out.join(eol)}${eol}`, 'utf8');
  return {
    file,
    failedLine: () => {
      let found: RegExpExecArray | null;
      try {
        found = /^(\d+) (-?\d+)/.exec(readFileSync(marker, 'utf8'));
      } catch {
        return undefined;
      }
      if (!found) return undefined;
      let at = Number(found[1]);
      // A line that only passes on a failure (`if errorlevel 1 exit /b 1`): the one before failed.
      if (at > 0 && units[at - 1]!.check === 'negative' && /^\s*if\b/i.test(units[at]!.text)) at--;
      const unit = units[at]!;
      const where =
        unit.first === unit.last ? `line ${unit.first}` : `lines ${unit.first}-${unit.last}`;
      const text = unit.text.split('\n')[0]!.trim();
      return `${where} of ${total} failed (exit ${found[2]!}): ${text}`;
    },
  };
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
  /** The line it failed at, in words, when it has several. */
  failedLine?: string;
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
    const script = writeScript(temp, 'check', command);
    const signal = AbortSignal.any([options.signal, limit]);
    const ran = await runScript(script.file, options.cwd, options.env, signal, () => {}, {
      leave: true,
      ...(options.onStart ? { onStart: options.onStart } : {}),
    });
    const failedLine = ran.code === 0 ? undefined : script.failedLine();
    return {
      ...ran,
      timedOut: limit.aborted && !options.signal.aborted,
      ...(failedLine === undefined ? {} : { failedLine }),
    };
  } finally {
    try {
      rmSync(temp, { recursive: true, force: true });
    } catch {
      // A file still held by what the check started: the temporary folder is cleaned by the OS.
    }
  }
}
