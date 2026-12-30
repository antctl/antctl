// `antctl wait <task|goal|flow run> [--timeout <time>] [--every <time>]` (FR-12.31; R05 decision 7, M9):
// waits until the task or goal is final, or, for a task, until it needs its assigner or a decision,
// then prints its result: state, the worker's report, outputs with where each is, the lane each run
// actually used and the cost (FR-13.22); for a goal, each of its tasks the same way. `--json` gives
// one object, with `outcome` and whether the time ran out. It exits 0 when the task or goal ended
// `done`, and 1 otherwise: it ended another way, it stopped for someone, or the time ran out. With
// no daemon running (or everything on hold) it fails at once and says how to fix it (P19 point 12).
// It starts nothing and writes only what it saw of taps and let be: it looks at the ledger every few
// seconds, and works the result out again only when something was written since. With a
// daemon of this build it subscribes to it instead (P25), and polls for the time left if the daemon
// goes away; a call the daemon won't answer (a run is live and none is named, another build)
// polls too, as does a call from an agent session, which hears only the questions routed to it
// (P46 point 3). A flow run (P42 point 4) is waited for until it ends, a step waits for you or it is
// held, printing the question and how to answer it; it exits 0 only when the run ended done.
// Waiting also ends, with `looks-odd` and exit 1, when a helper of the caller's looks odd (a tap,
// see `sessions/taps.ts`) and the target isn't settled: it prints the taps in place of the result.
// The caller's own process records that it saw them, and a wait started after that lets them be.
// Several ids (`a,b,c` or `a b c`, P93) are waited for one after another in the order given, each
// printing what a wait for it alone would, with a line between; `--json` gives one array of those
// objects. It ends when each has ended or stopped for someone, and exits 0 only when all ended done.
// A helper that looks odd or a Ctrl-C ends the waiting: the rest are shown as they are then.
import { envValue } from '../proc/env.js';
import { currentBuild, readDaemonFile } from '../daemon/daemon-file.js';
import { EXIT, QuietExit, UsageError, type ExitCode } from '../errors.js';
import { plainText } from '../files/text.js';
import { readLanes } from '../lanes/lanes-file.js';
import type { Ledger, SessionRow, Tap } from '../ledger/ledger.js';
import { visibleFor } from '../ledger/visible.js';
import { COMMAND, RUN_TOKEN_ENV } from '../name.js';
import { PIPE_INTERFACE, pingPipe, rawCall } from '../pipe/raw.js';
import { sessionName } from '../sessions/names.js';
import { foundSession, sessionAt, sessionOpen } from '../sessions/outside.js';
import { routedQuestions } from '../sessions/route.js';
import {
  leaveSeen,
  outputWidth,
  tapBlocks,
  tapCaller,
  tapsFor,
  tapsJson,
} from '../sessions/taps.js';
import { gitEnvOf } from '../worktrees/git.js';
import type { CommandSpec, Context } from './context.js';
import { cardLines } from './result-card.js';
import { tokensText } from '../scorecard/tokens.js';
import { shortId } from './ids.js';
import { withLedger } from './open.js';
import { taskOrGoal } from './outputs.js';
import {
  NO_DAEMON,
  ON_HOLD,
  block,
  checkTail,
  copyOutCommand,
  goalResult,
  outputText,
  relInRepo,
  stateWords,
  taskResult,
  whyLines,
  type GoalResult,
  type Outcome,
  type ResultDeps,
  type TaskResult,
} from './task-result.js';
import { readSpan } from '../units.js';

/** How often it looks by default, in ms: often enough to feel prompt, rarely enough to cost nothing. */
export const WAIT_EVERY_MS = 2_000;
/** It works the result out again at least this often, for what writes no row (a daemon gone). */
export const RECHECK_MS = 15_000;
/** The daemon's connection may take this long, in ms; its answer to a ping, this long again. */
const DAEMON_CONNECT_MS = 150;
const DAEMON_PING_MS = 1_000;
/** A subscription's answer may come this long after the time asked for. */
const DAEMON_SLACK_MS = 10_000;

export interface WaitOptions {
  timeout?: string;
  every?: string;
  full?: boolean;
  endTurn?: boolean;
  /** Told how the wait ended, before it exits. */
  ended?: (outcome: string) => void;
  /** What to call a target still at work when the time is out: why waiting for it was given up. */
  late?: 'looks-odd' | 'interrupted';
}

/**
 * What `wait` ends with: the result's outcome, that a helper looks odd, or that the time ran out or
 * it was stopped.
 */
export type WaitOutcome = Outcome | 'looks-odd' | 'timeout' | 'interrupted';

/** How a wait ended: the target's result, and with `looks-odd` the taps it ended for. */
interface Ended {
  result: Result;
  outcome: WaitOutcome;
  odd?: Tap[];
}

/** A time span an option gives (`readSpan`), more than none; in whole ms. */
export function spanMs(text: string, what: string): number {
  const value = readSpan(text) ?? 0;
  if (!(value > 0)) {
    throw new UsageError(`${what} "${text}" isn't a time span`, {
      fix: 'give a number with ms, s, m, h, d or w (500ms, 90s, 5m, 2h, 1d, 1w); a bare number is seconds',
    });
  }
  return Math.round(value);
}

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });

export type Result = { kind: 'task'; result: TaskResult } | { kind: 'goal'; result: GoalResult };

/**
 * Whether waiting is over: a task stops when it's final or needs someone (its assigner, a
 * decision, an answer, a review) or can't start; a goal when it's final (closed, or every task final) or
 * can't start. With
 * `until` `final`, only the end of either counts, or work that can't start.
 */
export function settled(result: Result, until: 'settled' | 'final' = 'settled'): boolean {
  const outcome = result.result.outcome;
  if (outcome === 'done' || outcome === 'failed') return true;
  // Work nothing will start (no daemon, or everything on hold) ends the wait at once, with the fix
  // (P19 point 12); the daemon's wait uses this too, so both ways act the same.
  if (outcome === 'not-starting') return true;
  return until === 'settled' && result.kind === 'task' && outcome === 'needs-you';
}

/** A task's or goal's result as it is now (the daemon's subscription works it out the same). */
export async function resultOf(
  ledger: Ledger,
  deps: ResultDeps,
  which: { task: string } | { goal: string },
): Promise<Result> {
  if ('task' in which) {
    return { kind: 'task', result: await taskResult(deps, (await ledger.task(which.task))!) };
  }
  return { kind: 'goal', result: await goalResult(deps, (await ledger.goal(which.goal))!) };
}

/** The recorded, open agent session a call comes from; none from a run, a plain shell or an unknown session. */
export async function callerSession(ctx: Context): Promise<SessionRow | undefined> {
  try {
    if (envValue(ctx.io.env, RUN_TOKEN_ENV)) return undefined;
    const found = foundSession(ctx.io.env, process.ppid);
    if (found.tool === 'shell') return undefined;
    const { withReadLedger } = await import('./read-ledger.js');
    return await withReadLedger(ctx, async (ledger) => {
      const live = await ledger.sessions({ live: true });
      // The row of the project the call is in, else the session's last active one (P50 point 1).
      return (
        (await sessionAt(ledger, live, found.key, ctx.io.cwd, sessionOpen)) ??
        live
          .filter((one) => one.key === found.key && sessionOpen(one))
          .sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt))
          .at(0)
      );
    });
  } catch {
    return undefined;
  }
}

/**
 * What a session hears (P46 point 3): a task waiting on a question for you that went to another
 * session isn't this session's to answer, so for it the task is still working; any open session of
 * the project may still `answer` it.
 */
async function forSession(ledger: Ledger, me: SessionRow, now: Result): Promise<Result> {
  if (now.kind !== 'task' || now.result.outcome !== 'needs-you') return now;
  const open = (await ledger.requests({ task: now.result.task, state: 'open' })).at(0);
  if (!open || open.toTask !== null) return now;
  const routed = (await routedQuestions(ledger, { pin: false })).find(
    (one) => one.request.id === open.id,
  );
  if (!routed?.to || routed.to.id === me.id) return now;
  return {
    kind: 'task',
    result: {
      ...now.result,
      outcome: 'working',
      why: `it asked a question that went to session '${sessionName(routed.to)}'; any session of the project may answer it with \`${COMMAND} answer ${shortId(open.id)} "<answer>"\``,
    },
  };
}

/** The one-line state for the progress notes and the head of the result. */
function stateLine(result: Result): string {
  const id = result.kind === 'task' ? result.result.task : result.result.goal;
  // A task that stopped short shows as `partial`, never `done` (issue 2).
  const partial = result.kind === 'task' && result.result.report?.status === 'partial';
  const state =
    partial && result.result.state === 'awaiting-assigner'
      ? 'partial'
      : partial && result.result.state === 'done'
        ? 'done (a partial report, accepted)'
        : result.kind === 'task'
          ? stateWords(result.result)
          : result.result.state;
  return `${result.kind} ${shortId(id)} is ${state}`;
}

/** An answer that says there is nothing to say. */
const saysNothing = (text: string | null): boolean => /^(none\.?|-)?$/i.test((text ?? '').trim());

/** What follows a task's card: what waits for you, the agent's own words and its outputs. */
function ownWords(task: TaskResult, indent: string): string[] {
  const out: string[] = [];
  // A cap is on the card already, with the command that lifts it.
  if (!task.lift) out.push(...whyLines(task, indent));
  const report = task.report;
  if (report) {
    out.push(...block('SUMMARY', report.summary, indent));
    if (!saysNothing(report.unsure)) out.push(...block('UNSURE', report.unsure, indent));
    if (!saysNothing(report.next)) out.push(...block('NEXT', report.next, indent));
    const outputs = task.outputs.filter((one) => one.run === report.run && !one.found);
    if (outputs.length > 0) {
      out.push(`${indent}OUTPUTS:`);
      for (const one of outputs) {
        out.push(`${indent}  ${outputText(one, task.commit, task.merged)}`);
      }
    }
  }
  out.push(...checkTail(task, indent));
  for (const line of task.unsavedRepos ?? []) out.push(`${indent}${line}`);
  if (task.innerRepos) {
    const names = task.innerRepos.map((one) => `${one}/`).join(', ');
    out.push(
      `${indent}${names} had a git repository of its own: the files are saved as normal files, and the copy with that history is kept`,
    );
  }
  // A task with no project has no folder of yours: its outputs are copied out by hand.
  for (const where of task.where) {
    if (where.kind === 'outputs' && task.project === null && where.there) {
      out.push(`${indent}copy them where you want: ${copyOutCommand(where.path)}`);
    }
  }
  return out;
}

/** The result as lines for people: a task's card first. */
function lines(result: Result, outcome: WaitOutcome, waited: number): string[] {
  const ended =
    outcome === 'timeout'
      ? [`the time ran out after ${Math.round(waited / 1000)}s`]
      : outcome === 'interrupted'
        ? ['stopped waiting']
        : [];
  if (result.kind === 'task') {
    const task = result.result;
    return [
      ...cardLines(task),
      '',
      `task ${shortId(task.task)}: ${task.title}`,
      ...ended,
      ...ownWords(task, ''),
    ];
  }
  const goal = result.result;
  const out = [
    `goal ${shortId(goal.goal)}: ${goal.text.split(/\r?\n/)[0]} · ${goal.state}`,
    ...ended,
  ];
  // A why of many lines (a sync's proposals) stays under its label.
  if (goal.why) {
    out.push(
      `  ${goal.outcome === 'needs-you' ? 'waits for you' : goal.outcome}: ${goal.why.replace(/\r?\n/g, '\n    ')}`,
    );
  }
  for (const task of goal.tasks) {
    out.push(`task ${shortId(task.task)}: ${task.title}`);
    out.push(...cardLines(task, 78).map((line) => `  ${line}`));
    out.push(...ownWords(task, '  '));
  }
  if (goal.tasks.length > 1) {
    out.push(`tokens: ${goal.cost.count > 0 ? tokensText(goal.cost.count) : goal.cost.text}`);
  }
  return out;
}

/**
 * The exit code, also as `--json` gives it: 0 for work that ended done, and for a review only when
 * it approves.
 */
export function exitOf(result: Result, outcome: WaitOutcome): ExitCode {
  if (outcome === 'interrupted') return EXIT.interrupted;
  if (outcome !== 'done') return EXIT.failed;
  const one =
    result.kind === 'task'
      ? result.result
      : result.result.tasks.length === 1
        ? result.result.tasks[0]
        : undefined;
  return one?.isReview && one.verdict !== 'approve' ? EXIT.failed : EXIT.ok;
}

/** One output of a task for the short `--json`: its name, where it is and the command to read it. */
function shortOutputs(task: TaskResult): { name: string; where: string; next: string }[] {
  const short = shortId(task.task);
  const out: { name: string; where: string; next: string }[] = [];
  const onBranch = task.commit
    ? `on branch ${task.commit.branch}, ${task.merged ? 'merged into your folder' : task.commit.part ? 'only a part in your folder' : 'not in your folder yet'}`
    : '';
  for (const output of task.outputs) {
    // The worktree, branch and commit entries repeat each other; the commit is one entry below.
    if (output.type === 'worktree' || output.type === 'branch' || output.type === 'commit')
      continue;
    if (output.found) continue;
    const file = output.type === 'file' || output.type === 'doc';
    const gone = output.state === 'gone';
    out.push({
      name: file ? relInRepo(output) : output.value,
      where: gone ? onBranch || 'no longer on disk' : (output.where ?? output.value),
      next: file && gone && task.commit ? `${COMMAND} outputs ${short} ${relInRepo(output)}` : '',
    });
  }
  if (task.commit) {
    out.push({
      name: `branch ${task.commit.branch}`,
      where: `commit ${task.commit.sha.slice(0, 12)}`,
      next: task.next,
    });
  }
  return out;
}

/** The task's own short facts, shared by the task and its place in a goal. */
function shortTask(task: TaskResult): Record<string, unknown> {
  return {
    id: task.task,
    shortId: shortId(task.task),
    state: task.state,
    summary: task.report?.summary ?? null,
    outputs: shortOutputs(task),
    canDo: task.canDo,
    tokens: task.cost.count,
    cost: task.cost.text,
    next: task.next,
    by: task.by,
    insteadOf: task.insteadOf,
    changed: task.changed,
    outside: task.outside,
    checked: task.checked && {
      state: task.checked.state,
      command: task.checked.command,
      why: task.checked.why,
    },
    ...(task.checkBefore ? { checkBefore: task.checkBefore } : {}),
    merged: task.merged,
    fixes: task.fixes,
    fixedBy: task.fixedBy,
    noChangeFix: task.noChangeFix,
    sendBack: task.sendBack,
    undo: task.undo,
    verdict: task.verdict,
    findings: task.findings,
  };
}

/**
 * The result as `--json` gives it (P30 point 7): short by default (id, shortId, state, summary,
 * outputs with name, where and next, cost, next) and everything with `--full`. camelCase only.
 */
function jsonOf(
  result: Result,
  outcome: WaitOutcome,
  waited: number,
  full: boolean,
): Record<string, unknown> {
  const base = {
    outcome,
    timedOut: outcome === 'timeout',
    exit: exitOf(result, outcome),
    waitedSeconds: Math.round(waited / 1000),
  };
  if (result.kind === 'goal') {
    const goal = result.result;
    if (full) return { kind: 'goal', ...goal, shortId: shortId(goal.goal), ...base };
    return {
      kind: 'goal',
      id: goal.goal,
      shortId: shortId(goal.goal),
      state: goal.state,
      summary: goal.why ?? null,
      tasks: goal.tasks.map(shortTask),
      tokens: goal.cost.count,
      cost: goal.cost.text,
      next: goal.tasks.map((one) => one.next).find((one) => one !== '') ?? '',
      ...base,
    };
  }
  const task = result.result;
  if (full) {
    return {
      kind: 'task',
      id: task.task,
      shortId: shortId(task.task),
      summary: task.report?.summary ?? null,
      laneUsed: task.runs.at(-1)?.lane ?? null,
      ...task,
      ...base,
    };
  }
  return { kind: 'task', ...shortTask(task), ...base };
}

/**
 * Waits through the daemon's subscription (P25 point 5): the target's result and outcome, or
 * undefined when the daemon isn't there, is of another build, won't answer for this call (a run
 * is live and no token is given; the call isn't one it may see) or goes away on the way, so the
 * caller polls for the time left.
 */
async function throughDaemon(
  ctx: Context,
  target: string,
  timeoutMs: number | undefined,
  start: number,
  signal: AbortSignal,
): Promise<Ended | undefined> {
  const file = readDaemonFile(ctx.home.dir);
  if (!file || file.build !== currentBuild()) return undefined;
  const pong = await pingPipe(file.pipe, {
    connectMs: DAEMON_CONNECT_MS,
    answerMs: DAEMON_PING_MS,
    signal,
  });
  if (pong?.build !== file.build) return undefined;
  const left = timeoutMs === undefined ? 0 : Math.max(1, timeoutMs - (Date.now() - start));
  const token = envValue(ctx.io.env, RUN_TOKEN_ENV);
  const reply = await rawCall(
    file.pipe,
    {
      v: PIPE_INTERFACE,
      type: 'wait',
      target,
      timeoutMs: left,
      ...(token ? { token } : {}),
      build: file.build,
    },
    {
      connectMs: DAEMON_CONNECT_MS,
      ...(timeoutMs === undefined ? {} : { answerMs: left + DAEMON_SLACK_MS }),
      signal,
    },
  );
  if (!reply.ok || reply.reply.type !== 'wait') return undefined;
  const { kind, result, outcome, odd } = reply.reply;
  if ((kind !== 'task' && kind !== 'goal') || typeof outcome !== 'string' || !result) {
    return undefined;
  }
  return {
    result: { kind, result } as Result,
    outcome: outcome as WaitOutcome,
    ...(odd ? { odd: odd as Tap[] } : {}),
  };
}

/** The taps in place of the result; when none is about the target, that it is still waited for. */
async function oddLines(ctx: Context, result: Result, taps: readonly Tap[]): Promise<string[]> {
  const { kind } = result;
  const id = result.kind === 'task' ? result.result.task : result.result.goal;
  const tasks = new Set(result.kind === 'task' ? [id] : result.result.tasks.map((one) => one.task));
  const out = await tapBlocks(ctx.home.dir, taps, { wait: id, width: outputWidth(ctx.io) });
  if (!taps.some((tap) => tasks.has(tap.task))) {
    out.push(`still waiting for: ${kind} ${shortId(id)} (${result.result.state})`);
  }
  const title = result.kind === 'task' ? result.result.title : result.result.text.split(/\r?\n/)[0];
  out.push(`${kind} ${shortId(id)}: ${title}`);
  return out;
}

/**
 * Records, in the caller's own process, that it saw the taps just printed. A failure changes
 * nothing of what the wait says: the next one gives them again.
 */
async function markSeen(
  ctx: Context,
  session: SessionRow | undefined,
  taps: readonly Tap[],
): Promise<void> {
  try {
    await withLedger(
      ctx,
      (ledger) =>
        ledger.recordOddSeen(
          taps.map((tap) => tap.id),
          tapCaller(ledger.verifiedCaller, session),
        ),
      { snapshot: false },
    );
  } catch {
    // Not recorded.
  }
}

/** True when `target` names a flow run and no task or goal (P42 point 4). */
async function isFlowRun(ctx: Context, target: string): Promise<boolean> {
  const end = target.trim().toLowerCase();
  if (end.length < 6) return false;
  const { withReadLedger } = await import('./read-ledger.js');
  return withReadLedger(ctx, async (ledger) => {
    const others =
      (await ledger.idsEndingWith('tasks', end)).length +
      (await ledger.idsEndingWith('goals', end)).length;
    return others === 0 && (await ledger.flowRun(end)) !== undefined;
  });
}

async function run(ctx: Context, target: string, options: WaitOptions): Promise<void> {
  // A flow run (P42 point 4): until it ends, a step waits for you, or it is held.
  if (await isFlowRun(ctx, target)) {
    const { waitOnRun } = await import('./flow.js');
    await waitOnRun(ctx, target, {
      until: 'you',
      strict: true,
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      ...(options.every === undefined ? {} : { every: options.every }),
      ...(options.ended === undefined ? {} : { ended: options.ended }),
      ...(options.late === undefined ? {} : { late: options.late }),
    });
    return;
  }
  const timeoutMs =
    options.timeout === undefined ? undefined : spanMs(options.timeout, '--timeout');
  const every = options.every === undefined ? WAIT_EVERY_MS : spanMs(options.every, '--every');
  const { file: lanes } = await readLanes(ctx.home.dir);
  const settings = await ctx.settings();
  const stop = new AbortController();
  const unhook = ctx.io.signals?.(() => stop.abort());
  const start = Date.now();
  try {
    // An agent session hears only its own questions, which the daemon's wait doesn't know (P46 point 3).
    const me = await callerSession(ctx);
    const subscribed =
      me === undefined
        ? await throughDaemon(ctx, target, timeoutMs, start, stop.signal)
        : undefined;
    const { result, outcome, odd } =
      subscribed ??
      (await withLedger(
        ctx,
        async (ledger): Promise<Ended> => {
          const which = await taskOrGoal(ledger, target);
          const deps: ResultDeps = {
            ledger,
            home: ctx.home.dir,
            lanes,
            visible: await visibleFor(ledger, ctx.home.dir),
            git: gitEnvOf({ home: ctx.home.dir, env: ctx.io.env, settings }),
            defaultTools: settings.runs.tools,
          };
          const compute = (): Promise<Result> => resultOf(ledger, deps, which);
          let seen = -1;
          let computedAt = 0;
          let said = '';
          let current: Result | undefined;
          const by = tapCaller(ledger.verifiedCaller, me);
          // Waiting again is the answer to the taps seen before: those helpers are let be.
          await leaveSeen(ledger, by, new Date(start).toISOString()).catch(() => undefined);
          for (;;) {
            const end = await ledger.historyEnd();
            if (end !== seen || Date.now() - computedAt >= RECHECK_MS || !current) {
              seen = end;
              computedAt = Date.now();
              current = await compute();
              if (me !== undefined) current = await forSession(ledger, me, current);
              if (settled(current)) return { result: current, outcome: current.result.outcome };
              // A reason that comes while the state stays is news too.
              const line = `${stateLine(current)}${current.result.why ? ` (${current.result.why})` : ''}`;
              if (line !== said && !ctx.json) {
                ctx.io.stderr(`waiting: ${plainText(line)}\n`);
              }
              said = line;
            }
            const taps = await tapsFor(ledger, by, which);
            if (taps.length > 0) return { result: current, outcome: 'looks-odd', odd: taps };
            if (stop.signal.aborted) return { result: current, outcome: 'interrupted' as const };
            const left = timeoutMs === undefined ? every : timeoutMs - (Date.now() - start);
            if (left <= 0) return { result: current, outcome: options.late ?? 'timeout' };
            await sleep(Math.min(every, left), stop.signal);
          }
        },
        { snapshot: false },
      ));
    const waited = Date.now() - start;
    const said = async (): Promise<string> => {
      if (ctx.json) {
        const json = jsonOf(result, outcome, waited, options.full === true);
        if (odd) json.odd = await tapsJson(ctx.home.dir, odd);
        return `${JSON.stringify(json, null, 2)}\n`;
      }
      const out = odd ? await oddLines(ctx, result, odd) : lines(result, outcome, waited);
      return out.map((line) => `${plainText(line)}\n`).join('');
    };
    ctx.io.stdout(await said());
    options.ended?.(outcome);
    if (odd) await markSeen(ctx, me, odd);
    const why = result.result.why ?? 'nothing will start it';
    // A cap says its own fix; this is for a hold or no background helper.
    if (outcome === 'not-starting' && (why.includes(ON_HOLD) || why.includes(NO_DAEMON))) {
      const held = why.includes(ON_HOLD);
      const fixes = [
        ...(held ? [`\`${COMMAND} resume\``] : []),
        ...(!held || why.includes(NO_DAEMON) ? [`\`${COMMAND} daemon --detach\``] : []),
      ];
      ctx.io.stderr(
        `the work won't start: ${why}; start it with ${fixes.join(' and ')}, then wait again\n`,
      );
    }
    const exit = exitOf(result, outcome);
    if (exit !== EXIT.ok) throw new QuietExit(exit);
  } finally {
    unhook?.();
  }
}

/** `wait` for several: one wait each, in the order given, with one time limit for all of them. */
async function several(ctx: Context, ids: readonly string[], options: WaitOptions): Promise<void> {
  const timeoutMs =
    options.timeout === undefined ? undefined : spanMs(options.timeout, '--timeout');
  // A wrong id fails at once, not after waiting for those before it.
  const { withReadLedger } = await import('./read-ledger.js');
  for (const id of ids) {
    if (!(await isFlowRun(ctx, id))) {
      await withReadLedger(ctx, (ledger) => taskOrGoal(ledger, id));
    }
  }
  const start = Date.now();
  const all: unknown[] = [];
  let exit: ExitCode = EXIT.ok;
  let given: WaitOptions['late'];
  for (const [index, id] of ids.entries()) {
    let said = '';
    const one: Context = {
      ...ctx,
      io: { ...ctx.io, stdout: (text) => void (said += text) },
    };
    const left = given ? 1 : timeoutMs && Math.max(1, timeoutMs - (Date.now() - start));
    try {
      await run(one, id, {
        ...options,
        ...(left === undefined ? {} : { timeout: `${left}ms` }),
        ...(given === undefined ? {} : { late: given }),
        ended: (outcome) => {
          if (outcome === 'looks-odd' || outcome === 'interrupted') given ??= outcome;
        },
      });
    } catch (error) {
      if (!(error instanceof QuietExit)) throw error;
      if (exit !== EXIT.interrupted) {
        exit = error.exitCode === EXIT.interrupted ? EXIT.interrupted : EXIT.failed;
      }
    }
    if (ctx.json) all.push(JSON.parse(said));
    else ctx.io.stdout(`${index === 0 ? '' : `\n${'-'.repeat(40)}\n\n`}${said}`);
  }
  if (ctx.json) ctx.io.stdout(`${JSON.stringify(all, null, 2)}\n`);
  if (exit !== EXIT.ok) throw new QuietExit(exit);
}

/** What `wait <task>` does, for a command that waits for a job it has just given out. */
export const waitForTask: (ctx: Context, target: string, options: WaitOptions) => Promise<void> =
  run;

/** `--end-turn` (P57): the calling run rests until one of its helpers has news. */
async function endTurn(ctx: Context, given: string): Promise<void> {
  const { newsLines } = await import('../runs/rest.js');
  const ids = given
    .split(',')
    .map((one) => one.trim())
    .filter((one) => one !== '');
  const flows = new Set<string>();
  for (const id of ids) if (await isFlowRun(ctx, id)) flows.add(id);
  const line = await withLedger(ctx, async (ledger) => {
    const me = ledger.callerTask();
    if (!me) {
      throw new UsageError('--end-turn is for an agent that works on a task', {
        fix: `wait without it: \`${COMMAND} wait ${given}\``,
      });
    }
    const refs: string[] = [];
    for (const id of ids) {
      if (flows.has(id)) refs.push(`flow:${(await ledger.flowRun(id.toLowerCase()))!.id}`);
      else {
        const found = await taskOrGoal(ledger, id);
        refs.push('task' in found ? `task:${found.task}` : `goal:${found.goal}`);
      }
    }
    // Their taps so far are seen: waiting again lets them be.
    await leaveSeen(ledger, `task:${me}`, new Date().toISOString());
    const news = await newsLines(ledger, refs, me);
    if (news.length > 0) return `there is news already, so go on:\n${news.join('\n')}`;
    await ledger.rest(refs);
    return 'end your turn now, with no report: you go on in this conversation as soon as one of them reports, asks, fails or looks odd';
  });
  ctx.io.stdout(`${line}\n`);
}

export const waitCommand: CommandSpec = {
  name: 'wait',
  summary:
    'wait until a task, goal or flow run is done or waits for someone, then print its result (exits 0 when it ended done)',
  needsHome: true,
  // Without a time limit it may hold the console's command line for as long as the work takes.
  terminal: (_args, options) =>
    options.timeout === undefined
      ? { kind: 'holds', hint: 'give --timeout, or follow the work with watch' }
      : undefined,
  configure(command) {
    command
      .argument(
        '<task-goal-or-run...>',
        "a task's, goal's or flow run's id, or 6 or more of its last characters; several with spaces or commas",
      )
      .option('--timeout <time>', 'stop waiting after this long: 90s, 5m, 2h (default: no limit)')
      .option('--every <time>', `how often to look (default: ${WAIT_EVERY_MS / 1000}s)`)
      .option('--full', 'with --json: everything, not the short result')
      .option('--end-turn', 'for an agent: end your turn now and go on when one of them has news');
  },
  async run(ctx, args, options) {
    const ids = [args[0]]
      .flat()
      .flatMap((one) => String(one).split(','))
      .map((one) => one.trim())
      .filter((one) => one !== '');
    if ((options as WaitOptions).endTurn === true) return endTurn(ctx, ids.join(','));
    if (ids.length === 0) throw new UsageError('say what to wait for: an id');
    if (ids.length === 1) return run(ctx, ids[0]!, options as WaitOptions);
    await several(ctx, ids, options as WaitOptions);
  },
};
