// `antctl watch <person|task>` (FR-12.19, FR-11.02, FR-11.04; P07 point 0.11): follows an agent
// live, in both runtimes, by reading its runs' logs in the ledger as they grow (`actions.jsonl`, or
// `full.jsonl` with `--full`), polling each file's size; nothing is asked of the daemon, so it works
// with the daemon off, and it's never a message (ADR-0024). A task is followed across its runs,
// from its latest, until it's final; a person (or process) through every live run and each that
// starts later, each line prefixed with its task's short id, until Ctrl+C. Each action is rendered
// as the run's terminal shows it, already redacted; under a terminal manager the run's terminal is
// named first, with how to attach to it.
//
// `--last <n>` reads instead of following (DESIGN A10 "The simple view"): the last n lines of a
// task's latest run and of its parts' (a job's, e.g. a sync's summaries), or of a person's live
// runs, then returns; the console's Home view reads it for a selected running task. A running run's
// lines end with this turn's actions and open commands, from its `doing.json`, until its action list
// has the turn. `--show` shows the task's live run's terminal beside you in the terminal manager,
// then returns.
import { statSync } from 'node:fs';
import { parseAgentRef } from '../agents/names.js';
import { AppError, UsageError } from '../errors.js';
import type { Ledger, RunRow } from '../ledger/ledger.js';
import { mustSee, projectOfRun, visibleFor, type Visible } from '../ledger/visible.js';
import { isFinalTask } from '../ledger/states.js';
import { COMMAND } from '../name.js';
import { durationText, readDoing } from '../runs/doing.js';
import { readRunLog, runLogFile, runLogGoal, type LoggedAction } from '../runs/logs.js';
import { renderAction } from '../runs/render.js';
import { HerdrClient } from '../runtime/herdr/client.js';
import { findHc, HC } from '../runtime/herdr/detect.js';
import type { CommandSpec, Context } from './context.js';
import { resolveId, shortId } from './ids.js';
import { withLedger } from './open.js';

/** How often the logs and the runs are looked at, in ms. */
export const WATCH_POLL_MS = 250;

/** What `watch` follows: a task across its runs, or an agent's live runs. */
export type WatchTarget = { task: string } | { agent: `${'person' | 'process'}:${string}` };

export interface WatchOptions {
  /** Every line the tool printed, not only its actions. */
  full: boolean;
  /** One entry per line as stored, with its run (and task). */
  json: boolean;
  /** Where lines go; notes go to `note` (stderr with `--json`). */
  out: (line: string) => void;
  note: (line: string) => void;
  /** Ends the watch (Ctrl+C). */
  signal?: AbortSignal;
  pollMs?: number;
  /** What the caller may see; absent for you. */
  visible?: Visible;
}

/** A run being followed: where its log is read up to, and what's been said of it. */
interface Followed {
  run: RunRow;
  goal: string | undefined;
  next: number;
  size: number;
  toldTerminal: boolean;
  done: boolean;
}

/** One line of the full log as people read it. */
function renderFull(entry: Record<string, unknown>): string {
  const text = typeof entry.line === 'string' ? entry.line : '';
  return entry.stream === 'err' ? `! ${text}` : text;
}

/** The line naming a run's terminal and how to attach to it (P07 point 0.11). */
export function terminalLine(run: RunRow): string {
  const name = run.terminalName ? ` (${run.terminalName})` : '';
  return `terminal ${run.terminal}${name}: attach with \`${HC} attach ${run.terminal}\``;
}

/** The line starting a run's part of the watch. */
function runLine(run: RunRow): string {
  const task = run.task === null ? '' : ` of task ${shortId(run.task)}`;
  const runtime = run.runtime ? `, runtime ${run.runtime}` : '';
  return `── run ${shortId(run.id)} (${run.agent ?? run.kind})${task} on ${run.lane}${runtime}`;
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });

/**
 * Follows `target` until its task is final, or until `signal` ends it; resolves when it ends.
 * The ledger is only read.
 */
export async function watchRuns(
  ledger: Ledger,
  home: string,
  target: WatchTarget,
  options: WatchOptions,
): Promise<void> {
  const { out, note, signal } = options;
  const kind = options.full ? 'full' : 'actions';
  const followed = new Map<string, Followed>();
  const byAgent = 'agent' in target;
  // A task is followed from its latest run on; its earlier runs are left out.
  const skip = new Set<string>();
  if ('task' in target) {
    const runs = await ledger.runs(target.task);
    for (const run of runs.slice(0, -1)) skip.add(run.id);
  }
  let toldWaiting = false;

  /** The runs to follow now that aren't yet. */
  const discover = async (): Promise<RunRow[]> => {
    if ('task' in target) {
      return (await ledger.runs(target.task)).filter(
        (run) => !skip.has(run.id) && !followed.has(run.id),
      );
    }
    return (await ledger.runningRuns()).filter(
      (run) => run.agent === target.agent && !skip.has(run.id) && !followed.has(run.id),
    );
  };

  /** Prints what's new in one run's log; marks it done once it ended and is read to its end. */
  const drain = async (one: Followed): Promise<void> => {
    const run = (await ledger.run(one.run.id)) ?? one.run;
    one.run = run;
    if (!one.toldTerminal && run.terminal) {
      one.toldTerminal = true;
      note(terminalLine(run));
    }
    const ended = run.state === 'ended';
    one.goal ??= runLogGoal(home, run.id);
    if (one.goal !== undefined) {
      let size: number;
      try {
        size = statSync(runLogFile(home, one.goal, run.id, kind)).size;
      } catch {
        size = 0;
      }
      if (size !== one.size) {
        const { entries, next } = readRunLog(home, one.goal, run.id, kind, one.next);
        one.next = next;
        // A line still being written grows the file again when it's whole.
        one.size = size;
        const prefix = byAgent ? `[${run.task === null ? 'wake' : shortId(run.task)}] ` : '';
        for (const entry of entries) {
          if (options.json) {
            out(
              JSON.stringify({
                run: run.id,
                ...(run.task === null ? {} : { task: run.task }),
                ...entry,
              }),
            );
          } else {
            out(
              `${prefix}${options.full ? renderFull(entry) : renderAction(entry as LoggedAction)}`,
            );
          }
        }
      }
    }
    if (ended) {
      one.done = true;
      if (!options.json)
        out(`── run ${shortId(run.id)} ended: ${run.endReason ?? 'without a reason'}`);
    }
  };

  while (!signal?.aborted) {
    const found = await discover();
    const seen = options.visible ? await seenRuns(ledger, options.visible, found) : found;
    for (const run of found) if (!seen.includes(run)) skip.add(run.id);
    for (const run of seen) {
      const one: Followed = {
        run,
        goal: undefined,
        next: 0,
        size: -1,
        toldTerminal: false,
        done: false,
      };
      followed.set(run.id, one);
      toldWaiting = false;
      if (run.terminal) {
        one.toldTerminal = true;
        note(terminalLine(run));
      }
      if (!options.json) out(runLine(run));
    }
    for (const one of followed.values()) if (!one.done) await drain(one);
    const live = [...followed.values()].some((one) => !one.done);
    if ('task' in target) {
      const task = await ledger.task(target.task);
      // A final task's last run has been read to its end.
      if (!task || (isFinalTask(task.state) && !live)) {
        if (!options.json && task) note(`task ${shortId(task.id)} is ${task.state}`);
        return;
      }
    } else if (!live && !toldWaiting) {
      toldWaiting = true;
      note(
        `${parseAgentRef(target.agent)?.name ?? target.agent} has no live run; waiting for its next`,
      );
    }
    // An agent's ended runs aren't running any more, so they aren't found again.
    if (byAgent) for (const [id, one] of followed) if (one.done) followed.delete(id);
    await sleep(options.pollMs ?? WATCH_POLL_MS, signal);
  }
}

/** One run's latest lines, for `watch --last`. */
export interface RunTail {
  run: string;
  task: string | null;
  title: string;
  /** Who runs it, in plain words: an agent's name, or `a helper` for a lane's own. */
  who: string;
  lane: string;
  runtime: string | null;
  terminal: string | null;
  terminalName: string | null;
  /** How it is, with how long, e.g. `running for 4m` or `ended done after 12m`. */
  state: string;
  startedAt: string;
  /** `: <its task's title>` for a part's run (or a person's), so a list says which; else empty. */
  of: string;
  lines: string[];
}

/** How long from `from` to `to` (or now): `40s`, `12m`, `3h 5m`. */
function spanText(from: string, to: string | null): string {
  const seconds = Math.max(
    0,
    Math.round(((to ? Date.parse(to) : Date.now()) - Date.parse(from)) / 1000),
  );
  if (!Number.isFinite(seconds)) return 'a while';
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * What a running run did and does in a turn its action list doesn't have yet: the turn's finished
 * actions, then each open command with how long it runs.
 */
async function doingLines(
  home: string,
  run: string,
  logged: readonly Record<string, unknown>[],
): Promise<string[]> {
  const doing = await readDoing(home, run);
  // Once the list has the turn's actions, these would show twice.
  if (!doing || logged.some((entry) => entry.turn === doing.turn)) return [];
  const now = Date.now();
  return [
    ...doing.recent.map(renderAction),
    ...doing.open.map(({ kind, text, startedAt }) => {
      const line = renderAction({ at: startedAt, turn: doing.turn, kind, text });
      return `${line} (running for ${durationText(now - Date.parse(startedAt))})`;
    }),
  ];
}

/** The last `count` lines of `run`'s log, as `watch` prints them. */
async function tailLines(
  home: string,
  run: RunRow,
  count: number,
  full: boolean,
): Promise<string[]> {
  const goal = runLogGoal(home, run.id);
  if (goal === undefined) return [];
  const { entries } = readRunLog(home, goal, run.id, full ? 'full' : 'actions');
  const lines = entries
    .slice(-count)
    .flatMap((entry) =>
      (full ? renderFull(entry) : renderAction(entry as LoggedAction)).split(/\r?\n/),
    );
  if (!full && run.state === 'running') lines.push(...(await doingLines(home, run.id, entries)));
  return lines.slice(-count);
}

/** The runs `target` names now: a task's latest and its parts' latest, or a person's live ones. */
async function runsOf(
  ledger: Ledger,
  target: WatchTarget,
  visible?: Visible,
): Promise<RunRow[]> {
  const found = await anyRunsOf(ledger, target);
  return visible ? seenRuns(ledger, visible, found) : found;
}

/** The runs the caller may see, the others counted as hidden. */
async function seenRuns(ledger: Ledger, visible: Visible, runs: RunRow[]): Promise<RunRow[]> {
  if (visible.all) return runs;
  const out: RunRow[] = [];
  for (const run of runs) if (!(await visible.hide(await projectOfRun(ledger, run)))) out.push(run);
  return out;
}

async function anyRunsOf(ledger: Ledger, target: WatchTarget): Promise<RunRow[]> {
  if ('agent' in target) {
    return (await ledger.runningRuns()).filter((run) => run.agent === target.agent);
  }
  const task = await ledger.task(target.task);
  if (!task) return [];
  const parts = (await ledger.tasks(task.goal === null ? {} : { goal: task.goal }))
    .filter((one) => one.parent === task.id)
    .reverse();
  const out: RunRow[] = [];
  for (const one of [task, ...parts]) {
    const latest = (await ledger.runs(one.id)).at(-1);
    if (latest) out.push(latest);
  }
  return out;
}

/** `watch --last`: each run's latest lines; with several, `lines` heads each one's with its who. */
export async function tailRuns(
  ledger: Ledger,
  home: string,
  target: WatchTarget,
  count: number,
  full: boolean,
  visible?: Visible,
): Promise<{ runs: RunTail[]; lines: { line: string }[] }> {
  const runs: RunTail[] = [];
  for (const run of await runsOf(ledger, target, visible)) {
    const task = run.task === null ? undefined : await ledger.task(run.task);
    const title = task?.title ?? 'woken without a task';
    const part = 'agent' in target || run.task !== target.task;
    runs.push({
      run: run.id,
      task: run.task,
      title,
      who: run.agent === null ? 'a helper' : (parseAgentRef(run.agent)?.name ?? run.agent),
      lane: run.lane,
      runtime: run.runtime,
      terminal: run.terminal,
      terminalName: run.terminalName,
      state:
        run.state === 'ended'
          ? `ended${run.endReason ? ` ${run.endReason}` : ''} after ${spanText(run.startedAt, run.endedAt)}`
          : `${run.state} for ${spanText(run.startedAt, null)}`,
      startedAt: run.startedAt,
      of: part ? `: ${title}` : '',
      lines: await tailLines(home, run, count, full),
    });
  }
  const lines = runs.flatMap((one) => [
    ...(runs.length > 1 ? [`── ${one.who}${one.of}`] : []),
    ...(one.lines.length > 0 ? one.lines : ['nothing logged yet']),
  ]);
  return { runs, lines: lines.map((line) => ({ line })) };
}

/** `watch --show`: the live run's terminal (a part's when the task has none) shown beside you. */
async function showRun(
  ledger: Ledger,
  target: WatchTarget,
  env: NodeJS.ProcessEnv,
  visible: Visible,
): Promise<RunRow> {
  const run = (await runsOf(ledger, target, visible)).find(
    (one) => one.state === 'running' && one.terminal !== null,
  );
  if (!run?.terminal) {
    throw new AppError("no live run of it is in a terminal manager's terminal", {
      fix: `\`${COMMAND} watch <person|task>\` follows its log`,
    });
  }
  const program = findHc(env);
  if (!program) {
    throw new AppError(`\`${HC}\` isn't on your PATH, so its terminal can't be shown`, {
      fix: `attach with \`${HC} attach ${run.terminal}\``,
    });
  }
  const client = new HerdrClient({ program, env });
  try {
    await client.show(run.terminal);
  } finally {
    await client.close();
  }
  return run;
}

/** The task or agent `text` names: an agent's name first, then a task's id or its end. */
export async function watchTarget(ledger: Ledger, text: string): Promise<WatchTarget> {
  const agent = await ledger.agent(text.trim());
  if (agent) return { agent: agent.ref };
  try {
    return { task: await resolveId(ledger, 'task', text) };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    throw new AppError(`there's no person, process or task "${text}"`, {
      fix: `\`${COMMAND} status\` shows them`,
    });
  }
}

export const watchCommand: CommandSpec = {
  name: 'watch',
  terminal: (_args, options) =>
    options.last !== undefined || options.show === true
      ? undefined
      : { kind: 'holds', hint: 'run it in your own terminal' },
  reads: (_args, options) => options.last !== undefined && options.show !== true,
  readsSpec: { only: ['--last'], unless: ['--show'] },
  summary: 'follow an agent live: a task across its runs, or a person',
  needsHome: true,
  configure: (command) =>
    command
      .argument('<person|task>', "a person's or process's name, or a task's id (or its end)")
      .option('--full', 'show every line the tool printed, not only its actions')
      .option('--last <n>', "print the last n lines of its runs (a task's parts' too) and return")
      .option('--show', "show its live run's terminal beside you in the terminal manager"),
  run: async (ctx: Context, args, options) => {
    const text = String(args[0]);
    if (options.last !== undefined || options.show === true) {
      const count = Number(options.last ?? 0);
      if (options.last !== undefined && (!Number.isInteger(count) || count < 1)) {
        throw new UsageError('--last takes a whole number of lines, e.g. 15');
      }
      await withLedger(
        ctx,
        async (ledger) => {
          const target = await watchTarget(ledger, text);
          const visible = await visibleFor(ledger, ctx.home.dir);
          if ('task' in target) await mustSee(visible, (await ledger.task(target.task))?.project);
          if (options.show === true) {
            const run = await showRun(ledger, target, ctx.io.env, visible);
            const name = run.terminalName ? ` (${run.terminalName})` : '';
            ctx.io.stdout(`terminal ${run.terminal}${name} shows beside you in ${HC}'s sidebar\n`);
            return;
          }
          const full = options.full === true;
          const tail = await tailRuns(ledger, ctx.home.dir, target, count, full, visible);
          if (ctx.json) {
            ctx.io.stdout(`${JSON.stringify(tail)}\n`);
            return;
          }
          for (const one of tail.runs) {
            const run = await ledger.run(one.run);
            const head = run ? [runLine(run)] : [];
            ctx.io.stdout(`${[...head, ...one.lines].join('\n')}\n`);
          }
          for (const line of visible.lines()) ctx.io.stdout(`${line}\n`);
        },
        { snapshot: false },
      );
      return;
    }
    const stop = new AbortController();
    const unlisten = ctx.io.signals?.(() => stop.abort());
    try {
      await withLedger(
        ctx,
        async (ledger) => {
          const target = await watchTarget(ledger, text);
          const visible = await visibleFor(ledger, ctx.home.dir);
          if ('task' in target) await mustSee(visible, (await ledger.task(target.task))?.project);
          await watchRuns(ledger, ctx.home.dir, target, {
            visible,
            full: options.full === true,
            json: ctx.json,
            out: (line) => ctx.io.stdout(`${line}\n`),
            note: (line) => (ctx.json ? ctx.io.stderr : ctx.io.stdout)(`${line}\n`),
            signal: stop.signal,
          });
        },
        { snapshot: false },
      );
    } finally {
      unlisten?.();
    }
  },
};
