// A flow's `cmd` step (P26 point 7, core-design section 5): a run of kind `command` on the lane
// `cmd/local`, which the daemon runs itself. The code branches on the run kind, never on the lane's
// name, and before any lane, pool or quota lookup: nothing here asks for a model or a quota.
//
// The command runs through the platform's shell from a small script file (a program and an
// argument array, never a shell option), in the flow run's worktree or the project's folder (the
// step's `cwd` relative to it), with its `gets` as files in the folder `GETS_DIR_ENV` names. Its
// output is captured, redacted like a log, and given as the step's one output (kept in a file of the
// flow run when it has none to give, or was stopped); its exit code is the
// answer, by the step's `exit` map, which the ledger reads when the run ends. The run's holder is
// the daemon, so a crash leaves a `command` run that leftover recovery recognises.
import { spawn } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AppError } from '../errors.js';
import { COMMAND, GETS_DIR_ENV } from '../name.js';
import { allowedEnvironment } from '../proc/env.js';
import { killTree } from '../proc/kill.js';
import { ownStartTime, type ProcessId } from '../proc/start-time.js';
import { SECRET_PATTERNS, credentialPatterns, type HiddenValue } from '../redact/patterns.js';
import { redactText } from '../redact/redact.js';
import { RunStop, endTask } from '../runs/end.js';
import {
  cleanFlowKept,
  worktreeFor,
  type StartDeps,
  type StartOutcome,
  type TaskStart,
} from '../runs/start.js';
import { LONG_PATHS_ENV, gitEnvOf } from '../worktrees/git.js';
import { flowRunLive, removeWorktree } from '../worktrees/worktrees.js';
import type { RunRow, TaskRow } from '../ledger/ledger.js';
import type { EndReason } from '../ledger/states.js';
import { keptOutputFile, liveOutputFile } from './live-output.js';
import { cmdStepOf, stepInputs } from './run.js';
import type { SnapStep } from './engine.js';

/** The lane every `cmd` step's run is on; a lane can't be configured with this prefix. */
export const CMD_LANE = 'cmd/local';

/** Output kept in memory from the command, in bytes: the tail past this is what failures show. */
const KEEP_BYTES = 256 * 1024;
/** Output given as the step's output text; more is written to a file and given as that. */
const TEXT_BYTES = 64 * 1024;
/** How much of the output's end is kept as the answer's `raw`. */
const TAIL_CHARS = 2000;
/** How often, at most, the output so far is written while the command runs. */
const LIVE_EVERY_MS = 500;

/** The program and arguments that run a script with the platform's shell. */
function shellCommand(script: string, env: NodeJS.ProcessEnv): { program: string; args: string[] } {
  return process.platform === 'win32'
    ? { program: env['ComSpec'] ?? env['COMSPEC'] ?? 'cmd.exe', args: ['/d', '/c', script] }
    : { program: '/bin/sh', args: [script] };
}

/** The text a script file holds: the step's command, as the platform's shell reads it. */
function scriptText(command: string): string {
  return process.platform === 'win32' ? `@echo off\r\n${command}\r\n` : `${command}\n`;
}

/**
 * The part of a running command's output that can be redacted safely: whole lines only, so no secret
 * (or character) that is only half there, and nothing from a block or a many-lined credential value
 * that hasn't ended.
 */
function settledOutput(output: string, hidden: readonly HiddenValue[]): string {
  let text = output.slice(0, output.lastIndexOf('\n') + 1);
  for (const begin of text.matchAll(/-----BEGIN([^-\r\n]*)/g)) {
    if (text.includes(`-----END${begin[1]!}`, begin.index)) continue;
    text = text.slice(0, begin.index);
    break;
  }
  let keep = text.length;
  for (const { value } of hidden) {
    // Its first lines have come and the rest hasn't: cut where it starts.
    for (let at = value.indexOf('\n'); at >= 0; at = value.indexOf('\n', at + 1)) {
      if (at + 1 < value.length && text.endsWith(value.slice(0, at + 1))) {
        keep = Math.min(keep, text.length - at - 1);
      }
    }
  }
  return text.slice(0, keep);
}

/** The last `TEXT_BYTES` of `text`, from the start of a character. */
function lastBytes(text: string): Buffer {
  const bytes = Buffer.from(text, 'utf8');
  let from = Math.max(0, bytes.length - TEXT_BYTES);
  while (from < bytes.length && (bytes[from]! & 0xc0) === 0x80) from++;
  return bytes.subarray(from);
}

/** What running the command gave. */
interface Ran {
  /** The exit code, or none when it didn't start or was killed. */
  code: number | undefined;
  output: string;
  /** Why it didn't run to an exit, when it didn't. */
  error?: string;
}

/**
 * Runs `script` with `cwd` and `env`, collecting stdout and stderr (their last `KEEP_BYTES`), until
 * it exits or `signal` aborts, which ends it with everything it started. While it runs, `onOutput`
 * is given what it printed so far, when something new came.
 */
function runScript(
  script: string,
  cwd: string,
  env: Record<string, string>,
  signal: AbortSignal | undefined,
  onOutput: (output: string) => void,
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
    let startError: string | undefined;
    const stop = (): void => {
      if (child.pid !== undefined) void killTree(child.pid, { group });
    };
    if (signal?.aborted) stop();
    signal?.addEventListener('abort', stop, { once: true });
    child.on('error', (error) => {
      startError = error.message;
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', stop);
      clearInterval(live);
      resolve({
        code: code ?? undefined,
        output: Buffer.concat(chunks).toString('utf8'),
        ...(startError === undefined ? {} : { error: startError }),
      });
    });
  });
}

/** `relative` inside `base`, or undefined when it would leave it. */
function insideOf(base: string, relative: string): string | undefined {
  const target = path.resolve(base, relative);
  const back = path.relative(base, target);
  return back.startsWith('..') || path.isAbsolute(back) ? undefined : target;
}

/**
 * Runs a queued `cmd` entry task: the run starts (and `input.onStarted` is told) before anything
 * else, so no second pass takes the task; then the command runs, and the run ends with its exit. The
 * outcome resolves when the run has ended.
 */
export async function startCmd(deps: StartDeps, input: TaskStart): Promise<StartOutcome> {
  const { ledger, settings } = deps;
  const task: TaskRow = input.task;
  const found = await cmdStepOf(ledger, task);
  if (!found) throw new AppError(`task ${task.id} isn't a flow's cmd step`);
  const { entry, run: flowRun, step } = found;
  const actor = step.actor as Extract<SnapStep['actor'], { kind: 'cmd' }>;
  const holder: ProcessId = { pid: process.pid, startedAt: ownStartTime() };
  const run = await ledger.startRun({
    task: task.id,
    lane: CMD_LANE,
    kind: 'command',
    agent: 'bare',
    why: input.why ?? 'a cmd step: the daemon runs it',
    effort: task.effort ?? settings.runs.effort,
    holder,
  });
  input.onStarted?.(run);

  const temp = mkdtempSync(path.join(tmpdir(), `${COMMAND}-cmd-`));
  const liveFile = liveOutputFile(deps.home, flowRun.id, task.id);
  const keptFile = keptOutputFile(deps.home, flowRun.id, entry.id);
  const removeLive = (): void => {
    for (const file of [liveFile, `${liveFile}.tmp`]) {
      try {
        rmSync(file, { force: true });
      } catch {
        // Left there: it is redacted, and the next start of this step removes it.
      }
    }
  };
  const patterns = () => [...credentialPatterns(ledger.hiddenValues()), ...SECRET_PATTERNS];
  // Renamed into place, so a reader never sees it half written.
  const writeLive = (output: string): void => {
    const settled = settledOutput(output, ledger.hiddenValues());
    mkdirSync(path.dirname(liveFile), { recursive: true });
    writeFileSync(`${liveFile}.tmp`, lastBytes(redactText(settled, patterns()).value));
    renameSync(`${liveFile}.tmp`, liveFile);
  };
  const leases: string[] = [];
  const end = async (
    reason: EndReason,
    detail: Record<string, unknown>,
    extra: { exit?: number; tail?: string; stop?: RunStop['stop'] } = {},
  ): Promise<RunRow> => {
    const current = (await ledger.run(run.id))!;
    // A command run settles its task from its exit: the ledger reads the answer. Any other end
    // follows the same table as every run's.
    const after =
      extra.exit !== undefined || reason === 'finished'
        ? ('awaiting-assigner' as const)
        : await endTask(ledger, current, reason, {
            interruptionsInARow: settings.runs.interruptionsInARow,
            stop: extra.stop,
          });
    await ledger.endRun(run.id, {
      reason,
      ...(after ? { task: after } : {}),
      detail,
      ...(extra.exit === undefined ? {} : { exit: extra.exit }),
      ...(extra.tail === undefined ? {} : { tail: extra.tail }),
    });
    return (await ledger.run(run.id))!;
  };

  try {
    // What an earlier run of this entry printed isn't this run's.
    rmSync(keptFile, { force: true });
    // Where it works: the flow run's one worktree, the project's folder, or a folder of the run's own.
    let dir: string;
    const project = task.project ?? undefined;
    const place = await worktreeFor(deps, { task, agent: 'bare', project });
    if ('refused' in place) {
      return { run: await end('finished', { why: place.refused }), refused: place.refused };
    }
    if (place.worktree) {
      dir = place.worktree.dir;
      let taken = await ledger.takeLease(place.worktree.lease, { holder });
      // The step before it on the flow run's branch may still be letting go of the lease.
      for (let again = 0; !taken.taken && again < 20; again++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        taken = await ledger.takeLease(place.worktree.lease, { holder });
      }
      if (!taken.taken) {
        const why = `its worktree ${place.worktree.row.path} is in use (pid ${taken.lease.holder.pid})`;
        return { run: await end('finished', { why }), refused: why };
      }
      leases.push(place.worktree.lease);
    } else if (place.inFolder && project !== undefined) {
      dir = place.inFolder.folder;
    } else {
      dir = path.join(deps.home, 'runs', 'flows', flowRun.id, 'work');
      mkdirSync(dir, { recursive: true });
    }
    const cwd = step.cwd === undefined ? dir : insideOf(dir, step.cwd);
    if (cwd === undefined || !existsSync(cwd)) {
      const why = `cwd ${step.cwd ?? ''} of step ${step.id} isn't a folder inside ${dir}`;
      return { run: await end('finished', { why }), refused: why };
    }

    // Its `gets`, one file per name, in the folder `ANTCTL_GETS_DIR` names.
    const gets = path.join(temp, 'gets');
    mkdirSync(gets, { recursive: true });
    for (const one of await stepInputs(ledger, flowRun, step)) {
      const file = path.join(gets, one.name.replace(/[^\w.@-]/g, '_'));
      if (one.kind === 'file' && existsSync(one.value)) copyFileSync(one.value, file);
      else writeFileSync(file, one.kind === 'file' ? '' : one.value, 'utf8');
    }
    const script = path.join(temp, process.platform === 'win32' ? 'step.cmd' : 'step.sh');
    writeFileSync(script, scriptText(actor.command), 'utf8');
    const env = {
      ...allowedEnvironment(settings.runs.baseEnvironment, deps.env),
      ...LONG_PATHS_ENV,
      [GETS_DIR_ENV]: gets,
    };

    removeLive();
    const ran = await runScript(script, cwd, env, deps.signal, writeLive);
    const redacted = redactText(ran.output, patterns()).value;
    const tail = redacted.slice(-TAIL_CHARS);
    const stopped = deps.signal?.aborted ? deps.signal.reason : undefined;
    // A stopped step gives nothing, and one without `gives` has no output to name: what it printed
    // is kept in a file of its own, before the end, so it is there when the step is seen to end.
    const name = stopped === undefined ? step.gives[0] : undefined;
    if (name === undefined && redacted !== '') {
      try {
        mkdirSync(path.dirname(keptFile), { recursive: true });
        writeFileSync(keptFile, redacted, 'utf8');
      } catch {
        // Only for reading later: the step ends as it did.
      }
    }
    if (stopped !== undefined) {
      const why = String(stopped instanceof RunStop ? stopped.why : `${COMMAND} was stopped`);
      const reason = stopped instanceof RunStop ? stopped.reason : 'interrupted';
      return {
        run: await end(reason, { why }, stopped instanceof RunStop ? { stop: stopped.stop } : {}),
      };
    }
    // The log is the step's one output, kept before the end that moves the flow run on.
    if (name !== undefined && redacted !== '') {
      if (Buffer.byteLength(redacted, 'utf8') > TEXT_BYTES) {
        const folder = path.join(deps.home, 'runs', 'flows', flowRun.id, entry.id.slice(-8));
        mkdirSync(folder, { recursive: true });
        const file = path.join(folder, `${name.replace(/[^\w.-]/g, '_')}.log`);
        writeFileSync(file, redacted, 'utf8');
        await ledger.recordFlowOutputs(entry.id, [
          { name, kind: 'file', value: file, bytes: Buffer.byteLength(redacted, 'utf8') },
        ]);
      } else {
        await ledger.recordFlowOutputs(entry.id, [{ name, kind: 'text', value: redacted }]);
      }
    }
    if (ran.code === undefined) {
      // It didn't start, or died without an exit code: an error of the step, with what it printed.
      const why = ran.error ?? 'the command ended without an exit code';
      return { run: await end('finished', { why }, { tail: tail === '' ? why : tail }) };
    }
    return { run: await end('finished', { why: `exit ${ran.code}` }, { exit: ran.code, tail }) };
  } finally {
    for (const lease of leases) await ledger.releaseLease(lease, { holder }).catch(() => undefined);
    rmSync(temp, { recursive: true, force: true });
    removeLive();
    await afterEnd(deps, task).catch(() => undefined);
  }
}

/**
 * A final entry task's worktree goes once its flow run has ended (a live flow run's branch goes on),
 * with the sessions its model entries kept for a loop back (P27 point 5).
 */
async function afterEnd(deps: StartDeps, task: TaskRow): Promise<void> {
  const { ledger, settings } = deps;
  const now = await ledger.task(task.id);
  if (!now || task.flowEntry === null) return;
  if (!['done', 'failed', 'dropped', 'cancelled', 'awaiting-assigner'].includes(now.state)) return;
  if (await flowRunLive(ledger, task.flowEntry)) return;
  const entry = await ledger.flowEntry(task.flowEntry);
  if (entry) await cleanFlowKept(deps, entry.run).catch(() => undefined);
  const own = await ledger.worktreeOf(task.id);
  if (own?.kind !== 'task') return;
  await removeWorktree({ ledger, home: deps.home, git: gitEnvOf(deps) }, own, {
    tries: settings.disk.removeTries,
    why: `flow step ${task.id} ended with its flow run`,
  });
}
