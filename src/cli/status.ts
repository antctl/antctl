import { AppError, UsageError } from '../errors.js';
import { sinceSummaryLines } from '../desk/since.js';
import { checkupLine } from '../checkup/line.js';
import { waitingCount } from '../checkup/kept.js';
import { backlogLine } from '../goals/backlog.js';
import { limitsThroughSessions, throughLines } from '../limits/through.js';
import { daemonAlive } from '../daemon/alive.js';
import { homeIsSetUp, ledgerFile, nestDir } from '../home/home.js';
import { snapshotFiles } from '../ledger/backups.js';
import { unknownSettings } from '../settings/unknown.js';
import { unknownKeyText } from '../files/unknown-keys.js';
import { COMMAND } from '../name.js';
import { agoText, localTime, stoppedText } from '../ui/ago.js';
import { DAEMON_EVENTS, type Ledger } from '../ledger/ledger.js';
import type { LanesFile } from '../lanes/lanes-file.js';
import { envValue } from '../proc/env.js';
import type { CommandSpec, Context } from './context.js';
import type { TaskFilters } from './goals-status.js';
import { resolveId, shortId } from './ids.js';
import { countStandings, inboxStandings } from './inbox.js';
import { keptCopies } from '../worktrees/worktrees.js';
import { withReadLedger } from './read-ledger.js';

import { fromText, holdText, parentTask, treeRows } from './task-tree.js';

// `status` only reads (P20 phase 2): it opens the ledger with `withReadLedger` and ends no leftover
// run, clears no terminal and probes no terminal manager; the daemon's cycle and the commands that
// change things do that. Its views load their modules inside the paths that use them, so
// `stats`, `ledger` and the others that import `table` from here load only this file's few imports.

/** One lane as `antctl status` shows it. */
export interface LaneStatus {
  lane: string;
  /** From the ledger's facts; `unchecked` until doctor or init has looked at it (FR-08.08). */
  state: string;
  tier: string;
  vendor: string;
  pool: string;
  tool: string;
  model: string;
  /** Its tool's cap (FR-17.35): `all`, `mid` or `cheap`. */
  cap?: string;
  /** The efforts lanes.toml lists for it, as listed there; none when it lists none. */
  efforts: string[];
  /**
   * Its strengths in lanes.toml, each with when the scorecard added it, if it did (FR-13.16); the
   * others are guesses or yours.
   */
  strengths: { kind: string; learned: string | null }[];
  /** Who set the state, and when. */
  setBy?: string;
  since?: string;
  /** The facts its state comes from (FR-08.08): installed, its pool's quota, the pauses. */
  facts?: { installed: boolean | null; quota: string; pauses: string[] };
  /**
   * What its tool's adapter can trim (P22): whether it takes antctl's base in place of its own, and
   * how closely it keeps a run to a tool level (`exact`, `coarse` or `none`). Only with `--lanes`.
   */
  canTrim?: { base: boolean; tools: string };
  /** Whether its tool can ask first (P21 part 1, P19 point 13): its adapter's `askFlags()`. Only with `--lanes`. */
  asks?: boolean;
}

/** A lane's `canTrim` in a few words, for the `--lanes` table: `base+tools`, `tools (coarse)`, `none`. */
function trimWords(trim: { base: boolean; tools: string }): string {
  const tools = trim.tools === 'exact' ? 'tools' : trim.tools === 'coarse' ? 'tools (coarse)' : '';
  return [...(trim.base ? ['base'] : []), ...(tools ? [tools] : [])].join('+') || 'none';
}

/** Why a tool's models can't run; the facts don't hold which of the three it is. */
const NOT_READY = `not installed, logged out, or its adapter fails; \`${COMMAND} doctor\` says which`;

/** Why a lane isn't ready, from its facts, for the status table. */
function laneWhy(lane: LaneStatus): string {
  const facts = lane.facts;
  if (!facts) return lane.state === 'unchecked' ? 'doctor has not looked yet' : '';
  const out: string[] = [];
  if (facts.pauses.includes('you')) out.push('paused by you');
  if (facts.pauses.includes('adapter')) out.push('paused after an adapter failure');
  if (facts.installed === false) out.push(NOT_READY);
  if (facts.installed === null) out.push('doctor has not looked yet');
  if (facts.quota !== 'fine') out.push(`pool ${facts.quota}`);
  return out.join(', ');
}

/** Where a cell may go on in the next line: at its spaces; when that isn't enough, after `/` and `-` too. */
const AT_SPACES = /(\s*)(\S+)/g;
const AT_JOINS = /(\s*)([^\s/-]*[/-]+|[^\s/-]+)/g;

/** A cell's text in lines of at most `width`, broken where `parts` allows; a longer part stays whole. */
function cellLines(cell: string, width: number, parts: RegExp): string[] {
  if (cell.length <= width) return [cell];
  const out: string[] = [];
  let line = '';
  for (const found of cell.matchAll(parts)) {
    if (line !== '' && line.length + found[0].length > width) {
      out.push(line);
      line = found[2]!;
    } else line += found[0];
  }
  return [...out, line];
}

/**
 * Rows of text, each column as wide as its widest cell. In a terminal of `width` columns the widest
 * columns give way until the rows fit, and what a column has no room for goes on under it.
 */
export function table(rows: string[][], width = Infinity): string[] {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((row) => row[i]!.length)));
  const over = (): boolean => widths.reduce((sum, one) => sum + one + 2, -2) > width;
  let parts = AT_SPACES;
  for (const next of [AT_SPACES, AT_JOINS]) {
    if (!over()) break;
    parts = next;
    const longest = (cell: string): number => {
      let most = 0;
      for (const found of cell.matchAll(next)) most = Math.max(most, found[0].length);
      return most;
    };
    const least = widths.map((_, i) => Math.max(...rows.map((row) => longest(row[i]!))));
    while (over()) {
      const room = widths.map((one, i) => (one > least[i]! ? one : 0));
      const most = Math.max(...room);
      if (most === 0) break;
      widths[room.indexOf(most)]!--;
    }
  }
  return rows.flatMap((row) => {
    const cells = row.map((cell, i) => cellLines(cell, widths[i]!, parts));
    return Array.from({ length: Math.max(...cells.map((one) => one.length)) }, (_, at) =>
      cells
        .map((one, i) => (one[at] ?? '').padEnd(widths[i]!))
        .join('  ')
        .trimEnd(),
    );
  });
}

/**
 * `table` for the caller's terminal: as wide as it is. The helper is told the width as COLUMNS; its
 * own terminal, when it has one, is another.
 */
export function fittedTable(ctx: Context): (rows: string[][]) => string[] {
  const told = Number(envValue(ctx.io.env, 'COLUMNS'));
  const own = ctx.ledger === undefined ? process.stdout.columns : undefined;
  const width = Number.isInteger(told) && told > 0 ? told : own || undefined;
  return (rows) => table(rows, ctx.io.isTerminal ? width : undefined);
}

/** A task as `antctl status` shows it, with its runs. */
export interface TaskStatus {
  id: string;
  kind: string;
  lane: string | null;
  state: string;
  assigner: string;
  created: string;
  runs: {
    id: string;
    lane: string;
    state: string;
    endReason: string | null;
    /** The effort asked for, and the level used on the lane (FR-08.24). */
    effort: string | null;
    effortUsed: string | null;
  }[];
}

/** A live run as `antctl status` shows it: where it runs (ADR-0019, P07 phase 2). */
export interface LiveRunStatus {
  id: string;
  kind: string;
  task: string | null;
  agent: string | null;
  lane: string;
  startedAt: string;
  /** Its task's title, for the line that lists it (P33 point 5). */
  title: string | null;
  /** The goal it serves: its task's, or a wake run's from its context (P33 point 5). */
  goal: string | null;
  /** The project of that task, or of a wake run's goal. */
  project: string | null;
  /** `native`, or the terminal manager it runs in; none for a run from before it was recorded. */
  runtime: string | null;
  /** Its terminal's address and name, under a terminal manager. */
  terminal: string | null;
  terminalName: string | null;
  /** Who gave its task, as `person:name` or `process:name`. */
  assigner: string | null;
  /**
   * The task whose run started this one (`--part-of`, or its assigner's task), so a view can show a
   * tree; null at the top. It may name a task that has no live run.
   */
  parent: string | null;
  /** Its task's state: a run on a task that isn't `running` is held up, not working. */
  taskState: string | null;
}

/** How long a run has run, as `1h 5m`, `3m 20s` or `12s`. */
function elapsed(startedAt: string, now: number = Date.now()): string {
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) return '-';
  const seconds = Math.max(0, Math.round((now - started) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** A task's short id and title as one cell, the title cut short. */
function taskCell(run: LiveRunStatus): string {
  if (run.task === null) return '-';
  const title = (run.title ?? '').replace(/\s+/g, ' ').trim();
  const shown = title.length > 40 ? `${title.slice(0, 39)}…` : title;
  return shown === '' ? shortId(run.task) : `${shortId(run.task)} ${shown}`;
}

/**
 * The live runs (P33 point 5): each with its id, kind, person or process (`-` for a run with
 * none), task and how long it has run; a session of yours says so. The everyday view says model and
 * leaves out where each runs; `--lanes` adds its runtime and terminal (P30 point 3).
 */
function liveLines(
  runs: readonly LiveRunStatus[],
  table: (rows: string[][]) => string[],
  detailed = false,
): string[] {
  if (runs.length === 0) return [];
  const tree = treeRows(
    runs,
    (run) => run.id,
    (run) =>
      run.parent === null ? null : (runs.find((one) => one.task === run.parent)?.id ?? null),
  );
  const rows = [
    [
      'running',
      'kind',
      'person',
      'task',
      'state',
      'for',
      detailed ? 'lane' : 'model',
      ...(detailed ? ['runtime', 'terminal'] : []),
    ],
    ...tree.map(({ item: run, prefix, root }) => [
      shortId(run.id),
      run.kind,
      prefix +
        (run.kind === 'desk'
          ? 'your session'
          : run.agent === null || run.agent === 'bare'
            ? run.lane.split('/').pop() || '-'
            : run.agent.replace(/^[a-z]+:/, '')),
      taskCell(run) + (root ? fromText(run.assigner, run.parent !== null) : ''),
      holdText(run.taskState) ?? (run.kind === 'task' ? 'running' : '-'),
      elapsed(run.startedAt),
      run.lane,
      ...(detailed
        ? [
            run.runtime ?? '-',
            run.terminal === null
              ? '-'
              : run.terminalName === null
                ? run.terminal
                : `${run.terminal} (${run.terminalName})`,
          ]
        : []),
    ]),
  ];
  return ['', ...table(rows)];
}

/**
 * An agent session of the project you're in (FR-12.17): one not known to have ended, and whether it
 * is open now, left antctl, or closed without a word.
 */
export interface SessionStatus {
  id: string;
  name: string;
  tool: string;
  folder: string;
  lastActive: string;
  state: 'open' | 'left' | 'closed';
}

/** The sessions of the project `folder` is in, the last active first. */
async function sessionStatuses(ledger: Ledger, folder: string): Promise<SessionStatus[]> {
  const live = await ledger.sessions({ live: true });
  if (live.length === 0) return [];
  const { inScope, scopeOf, sessionAlive } = await import('../sessions/outside.js');
  const { sessionName } = await import('../sessions/names.js');
  const scope = await scopeOf(ledger, folder);
  return live
    .filter((one) => inScope(scope, one.folder))
    .sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt))
    .map((one) => ({
      id: one.id,
      name: sessionName(one),
      tool: one.tool,
      folder: one.folder,
      lastActive: one.lastActiveAt,
      state: !sessionAlive(one) ? 'closed' : one.leftAt === null ? 'open' : 'left',
    }));
}

function sessionLines(
  sessions: readonly SessionStatus[],
  table: (rows: string[][]) => string[],
): string[] {
  if (sessions.length === 0) return [];
  const rows = [
    ['session', 'agent tool', 'last active', 'state'],
    ...sessions.map((one) => [one.name, one.tool, minute(one.lastActive), one.state]),
  ];
  return ['', ...table(rows)];
}

/**
 * A colony you've opened (FR-15.21, ADR-0033 point 7), as `--json` lists them for the
 * console: the last opened first, which one this is, and whether it's gone.
 */
export interface ColonyStatus {
  path: string;
  lastOpened: string;
  /** This command's colony. */
  current: boolean;
  /** It's no longer a colony (deleted, or its settings file gone). */
  missing: boolean;
}

/** The colonies you've opened, from the nest's list. */
async function colonyStatuses(ctx: Context): Promise<ColonyStatus[]> {
  const { colonyKey, coloniesFile, readKnownColonies } = await import('../home/known.js');
  const here = colonyKey(ctx.home.dir);
  const { colonies } = await readKnownColonies(coloniesFile(ctx.io.env, ctx.io.homedir));
  return colonies.map((one) => ({
    path: one.path,
    lastOpened: one.lastOpened,
    current: one.path === here,
    missing: !homeIsSetUp(one.path),
  }));
}

/**
 * A pool as `antctl status` shows it (ADR-0030 points 2 and 7): its quota state, its percentage
 * and spare quota, and each window's share now.
 */
export interface PoolStatus {
  pool: string;
  /** `out` until its reset, `probing` while one run may test it, or `ready` (FR-13.18). */
  state: 'out' | 'probing' | 'ready';
  until?: string;
  /**
   * Values you set by hand in lanes.toml that learning would set otherwise (ADR-0030 point 4): never
   * overwritten, shown "learned X, yours Y".
   */
  yours: { key: string; learned: number; yours: number }[];
  /** Its highest window's share, in percent, and whether every window is below its threshold. */
  percent: number;
  threshold: number;
  spare: boolean;
  /**
   * When the tool last reported any of this pool's windows (ISO-8601), from a run or a check on its
   * own (P32); null when it never did. The console shows its age.
   */
  reportedAt: string | null;
  windows: {
    name: string;
    source: 'reported' | 'default';
    period: string | null;
    /** Share used now, 0 to 1; 0 while it's unknown. */
    used: number;
    /** False while nothing tells its share (no current report and no size): `unknown`. */
    known: boolean;
    /** What counts as 100%, in weighted units; none until it's known. */
    size: number | null;
    resetsAt: string | null;
    /** When the tool last reported it, if it did in the current span (P32: its age is the report's). */
    at: string | null;
    /** The share it reported then. */
    reported: number | null;
  }[];
}

/** A time on your own clock, to the minute: `2030-01-01 05:00`. */
function minute(iso: string): string {
  return Number.isFinite(Date.parse(iso)) ? localTime(iso).slice(0, 16) : iso;
}

/** A window as one cell: `five_hour 25% (resets 2030-01-01 05:00)`, or `seven_day unknown`. */
function windowText(window: PoolStatus['windows'][number]): string {
  if (!window.known) return `${window.name} unknown`;
  const resets = window.resetsAt === null ? '' : ` (resets ${minute(window.resetsAt)})`;
  return `${window.name} ${Math.round(window.used * 100)}%${resets}`;
}

/** A pool's quota cell: its state, and that it has no spare quota for `low` work (FR-13.09). */
function quotaText(pool: PoolStatus): string {
  const state =
    pool.state !== 'out' ? pool.state : pool.until ? `out until ${minute(pool.until)}` : 'out';
  return pool.spare ? state : `${state}, no spare quota (${Math.round(pool.percent)}%)`;
}

/** The pools with something to show (out of quota, or with windows); `--json` gives them all. */
function poolLines(pools: readonly PoolStatus[], table: (rows: string[][]) => string[]): string[] {
  const shown = pools.filter((pool) => pool.state !== 'ready' || pool.windows.length > 0);
  if (shown.length === 0) return [];
  const rows = [
    ['pool', 'quota', 'windows'],
    ...shown.map((pool) => [
      pool.pool,
      quotaText(pool),
      pool.windows.map(windowText).join(', ') || '-',
    ]),
  ];
  const yours = pools.flatMap((pool) =>
    pool.yours.map(
      (one) =>
        `${pool.pool}: ${one.key.replace(':', ' of ')} learned ${one.learned}, yours ${one.yours}`,
    ),
  );
  return ['', ...table(rows), ...yours];
}

/** A window's name in plain words: `five_hour` is "5 hours", `seven_day` "7 days". */
function plainWindowName(name: string): string {
  const named: Record<string, string> = { five_hour: '5 hours', seven_day: '7 days' };
  return named[name] ?? name.replace(/_/g, ' ');
}

/** A report older than this says how old it is. */
const OLD_REPORT_MS = 60 * 60_000;

/**
 * The plans' shares for the everyday view (P30 point 3): one line per plan, in the plan's own
 * terms ("your claude-plan: 5 hours 25% used"), never next to a task as if it used them.
 */
function planLines(pools: readonly PoolStatus[], now = Date.now()): string[] {
  const shown = pools.filter((pool) => pool.windows.some((window) => window.known));
  if (shown.length === 0) return [];
  return [
    '',
    'your plans (how much of each allowance is used):',
    ...shown.map((pool) => {
      const parts = pool.windows
        .filter((window) => window.known)
        .map((window) => {
          const resets = window.resetsAt === null ? '' : `, resets ${minute(window.resetsAt)}`;
          return `${plainWindowName(window.name)} ${Math.round(window.used * 100)}% used${resets}`;
        });
      const low = pool.spare ? '' : '; running low, so small jobs wait';
      const out =
        pool.state === 'out'
          ? `; used up${pool.until ? ` until ${minute(pool.until)}` : ''}`
          : pool.state === 'probing'
            ? '; checking whether it is back'
            : '';
      // A report from a while ago says so: the share may have moved since.
      const age = pool.reportedAt === null ? 0 : now - Date.parse(pool.reportedAt);
      const told =
        age >= OLD_REPORT_MS
          ? ` (last reported ${agoText(pool.reportedAt, new Date(now).toISOString())})`
          : '';
      return `  ${pool.pool}: ${parts.join(', ')}${out || low}${told}`;
    }),
  ];
}

/** One line per budget that a plan can't be held to yet (FR-13.19); none when no budget is set. */
async function budgetGapLines(ledger: Ledger, lanes: LanesFile): Promise<string[]> {
  const { budgetsSet } = await import('../limits/limits.js');
  const budgets = await budgetsSet(ledger);
  if (budgets.length === 0) return [];
  const { budgetHolds, budgetNotes } = await import('../quota/estimate.js');
  const holds = await budgetHolds(ledger, lanes);
  return budgets.flatMap((budget) =>
    budgetNotes(budget.value, holds, false).map((note) => `  ${budget.on}: ${note}`),
  );
}

/**
 * Whether the daemon runs (ADR-0026, ADR-0027): its pid and since when; when it's off, since its
 * last stop, if one is recorded (the console's top bar, FR-17.05).
 */
interface DaemonStatus {
  running: boolean;
  pid?: number;
  since?: string;
}

/** The daemon holding the folder's lease, if its process is alive (FR-11.08). */
async function daemonStatus(colonyDir: string, ledger: Ledger): Promise<DaemonStatus> {
  // A pong from the daemon's pipe replaces the process walk (P25 point 6).
  const alive = await daemonAlive(colonyDir, ledger);
  const daemon = alive.alive ? await ledger.daemon() : undefined;
  if (!alive.alive || !daemon) {
    const stopped = (await ledger.history({ type: DAEMON_EVENTS.stopped, limit: 1 }))[0];
    return stopped ? { running: false, since: stopped.at } : { running: false };
  }
  return { running: true, pid: alive.pid ?? daemon.holder.pid, since: daemon.since };
}

/**
 * The daemon's line: in plain words ("the background helper") unless `detailed` (`--lanes`)
 * (P30 point 3). The command in the hint stays as it is, so it can be copied.
 */
function daemonText(daemon: DaemonStatus, detailed = false): string {
  if (detailed) {
    return daemon.running
      ? `daemon: running (pid ${daemon.pid}, since ${minute(daemon.since!)})`
      : `daemon: not running; work waits in the ledger until \`${COMMAND} daemon --detach\` starts it`;
  }
  return daemon.running
    ? `background helper: running since ${minute(daemon.since!)}`
    : `background helper: not running; work waits until \`${COMMAND} daemon --detach\` starts it`;
}

/**
 * Disk use against the disk budget (FR-12.17, FR-15.04, ADR-0013 §9): the total of `work/` and
 * `browser/_tmp/` as last measured. `status` only reads: the dispatcher measures it again when it's
 * over an hour old (P20 phase 2), so this shows the last measurement, if any.
 */
export interface DiskStatus {
  /** The total budget in bytes; null when none is set. */
  budget: number | null;
  /** Bytes in use at the last measurement; null when it was never measured. */
  used: number | null;
  /** Of `used`: the shared dependency stores, the worktrees and the browser copies. */
  stores: number | null;
  worktrees: number | null;
  browser: number | null;
  measuredAt: string | null;
  /** True when a budget is set and the use has reached it: tasks needing a new worktree wait. */
  over: boolean;
}

async function diskStatus(ledger: Ledger, budget: number | null): Promise<DiskStatus> {
  const { keptUse } = await import('../disk/measure.js');
  const use = await keptUse(ledger);
  const sum = (table: Record<string, number> | undefined): number | null =>
    table ? Object.values(table).reduce((a, b) => a + b, 0) : null;
  return {
    budget,
    used: use?.total ?? null,
    stores: use?.stores ?? null,
    worktrees: sum(use?.worktrees),
    browser: sum(use?.browser),
    measuredAt: use ? new Date(use.at).toISOString() : null,
    over: budget !== null && use !== undefined && use.total >= budget,
  };
}

function diskText(
  disk: DiskStatus,
  sizeText: (bytes: number) => string,
  detailed = false,
): string | undefined {
  if (disk.used === null) {
    return disk.budget === null
      ? undefined
      : `disk: not measured yet (budget ${sizeText(disk.budget)})`;
  }
  const when = disk.measuredAt === null ? '' : `, measured ${minute(disk.measuredAt)}`;
  if (disk.budget === null) return `disk: ${sizeText(disk.used)} in use, no budget set${when}`;
  const full = disk.over
    ? `; used up: tasks that need a new ${detailed ? 'worktree' : 'copy of your folder'} wait`
    : '';
  return `disk: ${sizeText(disk.used)} of ${sizeText(disk.budget)} in use (${Math.round((disk.used / disk.budget) * 100)}%)${when}${full}`;
}

/**
 * The ledger's snapshots kept in `ledger/backups/`, the newest first (the Ledger view's backups,
 * P12 phase 9).
 */
function backupNames(home: string): string[] {
  return snapshotFiles(ledgerFile(home)).reverse();
}

/** Test tasks shown (newest first) unless `--json` asks for them all (may change). */
const TASKS_SHOWN = 10;

/** A run as one cell: its end reason or state, and its effort (`report (max, used xhigh)`). */
function runText(run: TaskStatus['runs'][number]): string {
  const state = run.endReason ?? run.state;
  if (run.effort === null) return state;
  if (run.effortUsed === run.effort) return `${state} (${run.effort})`;
  return `${state} (${run.effort}, used ${run.effortUsed ?? 'none'})`;
}

function taskLines(tasks: readonly TaskStatus[], table: (rows: string[][]) => string[]): string[] {
  if (tasks.length === 0) return [];
  const rows = [
    ['test task', 'lane', 'state', 'runs'],
    ...tasks
      .slice(0, TASKS_SHOWN)
      .map((task) => [
        shortId(task.id),
        task.lane ?? '-',
        task.state,
        task.runs.map(runText).join(', ') || '-',
      ]),
  ];
  const more = tasks.length > TASKS_SHOWN ? [`and ${tasks.length - TASKS_SHOWN} older`] : [];
  return ['', ...table(rows), ...more];
}

/** Every lane as a table, with why one isn't ready, the counts and the strengths (`--lanes`). */
function laneTableLines(
  lanes: readonly LaneStatus[],
  table: (rows: string[][]) => string[],
): string[] {
  if (lanes.length === 0) return ['no lanes in lanes.toml'];
  // Why a lane isn't ready, from its facts (FR-08.08), when one isn't.
  const whys = lanes.map(laneWhy);
  const why = whys.some((text) => text !== '');
  const rows = [
    ['lane', 'state', 'tier', 'vendor', 'pool', 'can_trim', ...(why ? ['why'] : [])],
    ...lanes.map((lane, at) => [
      lane.lane,
      lane.state,
      lane.tier,
      lane.vendor,
      lane.pool,
      lane.canTrim ? trimWords(lane.canTrim) : '?',
      ...(why ? [whys[at]!] : []),
    ]),
  ];
  const counts = new Map<string, number>();
  for (const lane of lanes) counts.set(lane.state, (counts.get(lane.state) ?? 0) + 1);
  const summary = [...counts].map(([state, n]) => `${n} ${state}`).join(', ');
  const out = [...table(rows), `${lanes.length} lane(s): ${summary}`];
  // Each lane's strengths, the ones the scorecard learned marked with when (FR-13.16).
  for (const lane of lanes.filter((one) => one.strengths.length > 0)) {
    const kinds = lane.strengths.map((one) =>
      one.learned === null ? one.kind : `${one.kind} (learned ${minute(one.learned)})`,
    );
    out.push(`${lane.lane} strengths: ${kinds.join(', ')}`);
  }
  return out;
}

/** A lane's state in plain words, for the per-tool summary. */
function plainState(lane: LaneStatus): string {
  if (lane.facts?.pauses.includes('you')) return 'off';
  switch (lane.state) {
    case 'ready':
      return 'ready';
    case 'paused':
      return 'paused after a failure';
    case 'out-of-quota':
      return 'used up for now';
    case 'disabled':
      return `can't run (${NOT_READY})`;
    default:
      return 'not checked yet';
  }
}

const STATE_ORDER = [
  'ready',
  'used up for now',
  'off',
  'paused after a failure',
  `can't run (${NOT_READY})`,
  'not checked yet',
];

/**
 * The models, one line per agent tool (R05 m6): how many are ready, off, out of quota (until the
 * earliest reset among them) and so on, so a tool's many free lanes out of quota take one line.
 */
function toolSummaryLines(lanes: readonly LaneStatus[], pools: readonly PoolStatus[]): string[] {
  if (lanes.length === 0) return ['', `no models yet: \`${COMMAND} init\` adds your agent tools`];
  const byTool = new Map<string, LaneStatus[]>();
  for (const lane of lanes) byTool.set(lane.tool, [...(byTool.get(lane.tool) ?? []), lane]);
  const out = ['', 'models by agent tool:'];
  for (const [tool, mine] of byTool) {
    const counts = new Map<string, number>();
    for (const lane of mine) {
      const state = plainState(lane);
      counts.set(state, (counts.get(state) ?? 0) + 1);
    }
    const until = mine
      .filter((lane) => lane.state === 'out-of-quota')
      .map((lane) => pools.find((pool) => pool.pool === lane.pool)?.until)
      .filter((at): at is string => at !== undefined)
      .sort()[0];
    const parts = STATE_ORDER.filter((state) => counts.has(state)).map((state) => {
      const n = counts.get(state)!;
      return state === 'used up for now' && until !== undefined
        ? `${n} used up until ${minute(until)}`
        : `${n} ${state}`;
    });
    out.push(`  ${tool}: ${parts.join(', ')}`);
  }
  return out;
}

interface StatusOptions {
  lanes?: boolean;
  full?: boolean;
  planVersion?: string;
  goal?: string;
  person?: string;
  project?: string;
  state?: string;
  since?: string;
}

/** `status <goal>`, or the goals' tasks picked by the filters given (FR-12.17). */
async function goalStatus(
  ctx: Context,
  goalText: string | undefined,
  options: StatusOptions,
): Promise<void> {
  const version = options.planVersion === undefined ? undefined : Number(options.planVersion);
  if (version !== undefined && (!Number.isInteger(version) || version < 1)) {
    throw new UsageError(`"${options.planVersion}" isn't a plan version`, {
      fix: 'give 1, 2, …',
    });
  }
  const { RESTRICTED_GOAL, visibleFor } = await import('../ledger/visible.js');
  const { filteredTaskLines, filteredTasks, oneGoal, oneGoalLines, sinceTime } =
    await import('./goals-status.js');
  const out = await withReadLedger(ctx, async (ledger) => {
    const visible = await visibleFor(ledger, ctx.home.dir);
    if (goalText !== undefined) {
      const goal = (await ledger.goal(await resolveId(ledger, 'goal', goalText)))!;
      // A goal its lane's vendor may not see shows only as one (ADR-0018 point 3).
      if (await visible.hide(goal.project)) {
        const shown = { id: goal.id, text: RESTRICTED_GOAL, hidden: visible.lines() };
        return ctx.json
          ? [JSON.stringify(shown, null, 2)]
          : [`goal ${shortId(goal.id)}: ${RESTRICTED_GOAL}`, ...visible.lines()];
      }
      const view = await oneGoal(ledger, goal, version);
      return ctx.json
        ? [JSON.stringify(view, null, 2)]
        : oneGoalLines(view, fittedTable(ctx), minute);
    }
    const filters: TaskFilters = {};
    if (options.goal !== undefined) filters.goal = await resolveId(ledger, 'goal', options.goal);
    if (options.person !== undefined) filters.person = options.person;
    if (options.project !== undefined) filters.project = options.project;
    if (options.state !== undefined) filters.states = options.state.split(',').map((s) => s.trim());
    if (options.since !== undefined) filters.since = sinceTime(options.since);
    const tasks = await filteredTasks(ledger, filters, visible);
    return ctx.json
      ? [JSON.stringify({ tasks, hidden: visible.lines() }, null, 2)]
      : [...filteredTaskLines(tasks, fittedTable(ctx)), ...visible.lines()];
  });
  ctx.io.stdout(out.map((line) => `${line}\n`).join(''));
}

// `antctl status` (P03 phase 3, P04, P06 phase 2; FR-08.08, FR-08.24, FR-09.09, FR-12.17,
// FR-13.04, FR-13.05): the lanes (name, state, tier, vendor and pool), the pools (out of quota
// until when, and the window shares their tools reported), the goals, and the test tasks with
// their runs, end reasons and efforts. It reads, except that with no daemon it first checks the
// limits that are stale, with no model call (P32). Ending the runs a command that's gone left
// behind (FR-11.12) is the daemon's, and a command that changes things (P20 phase 2). Persons and processes are listed with their state, creator and lanes, an invalid
// one with why, and `status <agent>` shows one (P05 phase 3); `status <goal>` shows a goal with
// its plan, and the filters pick the goals' tasks.
export const statusCommand: CommandSpec = {
  name: 'status',
  // Only reads: a console view may read from it (ADR-0033 point 2).
  reads: true,
  sameForAll: true,
  summary:
    "what's running, what needs you, the goals and team, and the models per tool; or one agent or goal",
  needsHome: true,
  configure(command) {
    command
      .argument('[agent-or-goal]', "a person or process, or a goal's id, to show in full")
      .option('--plan-version <n>', 'with a goal: an earlier version of its plan')
      .option('--goal <id>', "only this goal's tasks")
      .option('--person <name>', "only this person's tasks")
      .option('--project <name>', "only this project's tasks")
      .option('--state <states>', 'only tasks in these states (comma-separated)')
      .option(
        '--since <time>',
        'only tasks changed since: an ISO time, 30m, 2h or 1d ago, or today',
      )
      .option(
        '--full',
        'with --json: the whole object (lanes, pools, team, goals, sessions, tasks), not the short summary',
      )
      .option('--lanes', 'every model (lane) in full, with its pool, quota and test tasks');
  },
  async run(ctx, args, rawOptions) {
    const options = rawOptions as StatusOptions;
    const name = typeof args[0] === 'string' ? args[0] : undefined;
    const filtered = ['goal', 'person', 'project', 'state', 'since'].some(
      (key) => options[key as keyof StatusOptions] !== undefined,
    );
    if (name === undefined && filtered) {
      await goalStatus(ctx, undefined, options);
      return;
    }
    if (name !== undefined) {
      // Changes made in your colony are recorded by the daemon and the commands that change
      // things, so this shows what the ledger holds (P20 phase 2).
      const { agentStatuses, oneAgentLines } = await import('./agents-status.js');
      const agent = await withReadLedger(ctx, async (ledger) =>
        (await agentStatuses(ctx, ledger)).find((one) => one.name === name),
      );
      if (!agent) {
        if (/^[0-9a-f-]{6,}$/.test(name)) {
          await goalStatus(ctx, name, options);
          return;
        }
        throw new AppError(`there's no person, process or goal "${name}"`, {
          fix: `see them all with \`${COMMAND} status\``,
        });
      }
      ctx.io.stdout(
        ctx.json
          ? `${JSON.stringify(agent, null, 2)}\n`
          : oneAgentLines(agent, minute)
              .map((line) => `${line}\n`)
              .join(''),
      );
      return;
    }
    // With no daemon, stale limits are checked now, with no model call, at most once per interval
    // (P32); a check that goes wrong never fails the status.
    try {
      const { refreshForStatus } = await import('./limits-refresh.js');
      await refreshForStatus(ctx);
    } catch (error) {
      ctx.io.stderr(
        `note: the limits weren't checked: ${error instanceof Error ? error.message : String(error)}
`,
      );
    }
    const { DEFAULT_SPARE_THRESHOLD, readLanes } = await import('../lanes/lanes-file.js');
    const { capOf } = await import('../lanes/caps.js');
    const { yoursAgainstLearned } = await import('../quota/observe.js');
    const { readPoolViews } = await import('../quota/windows.js');
    const { learnedStrengths } = await import('../scorecard/strengths.js');
    const { sizeText } = await import('../disk/measure.js');
    const { visibleFor } = await import('../ledger/visible.js');
    const { agentLines, agentStatuses, projectLines, projectStatuses } =
      await import('./agents-status.js');
    const { goalLines, goalStatuses } = await import('./goals-status.js');
    const { file } = await readLanes(ctx.home.dir);
    // The everyday text; `--json` and `--lanes` show other parts, and only what shows is worked out.
    const everyday = !ctx.json && options.lanes !== true;
    const {
      lanes,
      pools,
      tasks,
      agents,
      projects,
      goals,
      daemon,
      hold,
      live,
      sessions,
      disk,
      hidden,
      counts,
      since,
      limitChanges,
      backlog,
      budgetGaps,
      keptCopies: kept,
      checkup,
    } = await withReadLedger(ctx, async (ledger) => {
      const visible = await visibleFor(ledger, ctx.home.dir);
      const daemon = await daemonStatus(ctx.home.dir, ledger);
      const hold = await ledger.hold();
      const agents = await agentStatuses(ctx, ledger);
      const goals = await goalStatuses(ledger, visible);
      const projects = await projectStatuses(ctx, ledger);
      const states = await ledger.laneStates();
      const poolStates = await ledger.poolStates();
      const views = await readPoolViews(ledger, file, Date.now());
      const reports = await ledger.poolWindows();
      const settings = await ctx.settings();
      const live: LiveRunStatus[] = [];
      const wakeGoals = new Map((await ledger.liveWakes()).map((wake) => [wake.run, wake.goal]));
      const runningRuns = await ledger.runningRuns();
      const firedFrom = await ledger.firedFrom();
      // Each agent and the task its live run is on: an assigner's task is the parent.
      const working = new Map<string, string>();
      for (const run of runningRuns) {
        if (run.task !== null && run.agent !== null && !working.has(run.agent)) {
          working.set(run.agent, run.task);
        }
      }
      for (const run of runningRuns) {
        const task = run.task === null ? undefined : await ledger.task(run.task);
        const goal = run.kind === 'wake' ? (wakeGoals.get(run.id) ?? null) : (task?.goal ?? null);
        const project =
          run.kind === 'wake'
            ? goal === null
              ? null
              : ((await ledger.goal(goal))?.project ?? null)
            : (task?.project ?? null);
        live.push({
          id: run.id,
          kind: run.kind,
          task: run.task,
          agent: run.agent,
          lane: run.lane,
          startedAt: run.startedAt,
          title: task?.title ?? null,
          goal,
          project,
          runtime: run.runtime,
          terminal: run.terminal,
          terminalName: run.terminalName,
          assigner: task?.assigner ?? null,
          parent: task === undefined ? null : parentTask(task, working, firedFrom),
          taskState: task?.state ?? null,
        });
      }
      const tasks: TaskStatus[] = [];
      for (const task of await ledger.tasks({ kind: 'check' })) {
        tasks.push({
          id: task.id,
          kind: task.kind ?? '',
          lane: task.lane,
          state: task.state,
          assigner: task.assigner,
          created: task.createdAt,
          runs: (await ledger.runs(task.id)).map((run) => ({
            id: run.id,
            lane: run.lane,
            state: run.state,
            endReason: run.endReason,
            effort: run.effort,
            effortUsed: run.effortUsed,
          })),
        });
      }
      const learned = await learnedStrengths(ledger);
      const lanes = Object.entries(file.lanes).map(([name, lane]): LaneStatus => {
        const state = states.get(name);
        const status: LaneStatus = {
          lane: name,
          // A lane doctor hasn't looked at is `unchecked`, whatever else is known of it.
          state:
            state && !(state.state === 'disabled' && state.installed === null)
              ? state.state
              : 'unchecked',
          tier: lane.tier,
          vendor: lane.vendor,
          pool: lane.pool,
          tool: lane.tool,
          model: lane.model,
          cap: capOf(file, lane.tool),
          efforts: [...lane.efforts],
          strengths: lane.strengths.map((kind) => ({
            kind,
            learned: learned.get(name)?.get(kind) ?? null,
          })),
        };
        if (state) {
          status.setBy = state.actor;
          status.since = state.at;
          status.facts = {
            installed: state.installed,
            quota: state.quota,
            pauses: [...state.pauses],
          };
        }
        return status;
      });
      // What each tool can trim (P22): asked of its adapter only for the full lane view.
      if (options.lanes === true) {
        const { toolFacts } = await import('../lanes/asks.js');
        const facts = await toolFacts(
          ctx,
          ledger,
          lanes.map((one) => one.tool),
        );
        for (const one of lanes) {
          const fact = facts.get(one.tool);
          if (fact) one.canTrim = fact.trim;
          one.asks = fact?.asks ?? false;
        }
      }
      // Every pool of a lane, then any other one the ledger knows.
      const names = [...new Set([...views.keys(), ...poolStates.keys()])];
      const iso = (ms: number | null): string | null =>
        ms === null ? null : new Date(ms).toISOString();
      const pools: PoolStatus[] = [];
      for (const name of names) {
        const state = poolStates.get(name);
        const view = views.get(name);
        const status: PoolStatus = {
          pool: name,
          state: state?.state ?? 'ready',
          percent: view?.percent ?? 0,
          threshold: view?.threshold ?? DEFAULT_SPARE_THRESHOLD,
          spare: view?.spare ?? true,
          reportedAt:
            (reports.get(name) ?? [])
              .map((one) => one.at)
              .sort()
              .at(-1) ?? null,
          yours: everyday
            ? []
            : await yoursAgainstLearned({ ledger, home: ctx.home.dir, settings }, name),
          windows: (view?.windows ?? []).map((window) => ({
            name: window.name,
            source: window.source,
            period: window.period,
            used: window.used,
            known: window.known,
            size: window.size ?? null,
            resetsAt: iso(window.resetsAt),
            at: iso(window.reported?.at ?? null),
            reported: window.reported?.used ?? null,
          })),
        };
        if (state?.state === 'out' && state.until !== null) status.until = state.until;
        pools.push(status);
      }
      const inbox = ledger.callerRef() === 'you' ? await inboxStandings(ledger) : undefined;
      return {
        lanes,
        pools,
        tasks,
        agents,
        projects,
        goals,
        daemon,
        hold,
        live,
        sessions: await sessionStatuses(ledger, ctx.io.cwd),
        disk: await diskStatus(ledger, settings.disk.budgetBytes),
        keptCopies: await keptCopies(ledger, ctx.home.dir),
        hidden: visible.lines(),
        // Your inbox's open items, for the line that says something needs you (R05 m6).
        counts: inbox === undefined ? null : countStandings(inbox),
        // "Since you last looked" (P30 point 1): read-only, with the daemon state read above.
        since: everyday
          ? await sinceSummaryLines(ledger, visible, {
              daemonUp: daemon.running,
              ...(inbox === undefined ? {} : { inbox }),
            })
          : [],
        // Limits given through a session that acts for you (P44 point 1).
        limitChanges: await limitsThroughSessions(ledger),
        backlog: everyday ? await backlogLine(ledger) : undefined,
        budgetGaps: everyday ? await budgetGapLines(ledger, file) : [],
        // The check-up's kept list, counted; a run isn't told.
        checkup: ledger.verifiedCaller.kind === 'run' ? 0 : await waitingCount(ledger, settings),
      };
    });
    const needsYou = counts?.needsYou ?? null;
    if (ctx.json && options.full !== true && options.lanes !== true) {
      // Short by default for agents (P19 point 12): what runs, what needs you, the counts.
      const short = {
        daemon,
        ...(hold ? { hold } : {}),
        running: live.map((run) => ({
          id: run.id,
          kind: run.kind,
          task: run.task,
          agent: run.agent,
          lane: run.lane,
          startedAt: run.startedAt,
          goal: run.goal,
          project: run.project,
          /** The task whose run started this one (`--part-of`, or its assigner's task), or null. */
          parent: run.parent,
          assigner: run.assigner,
          taskState: run.taskState,
        })),
        needsYou,
        limitChanges,
        checkup,
        counts: {
          running: live.length,
          lanes: lanes.length,
          readyLanes: lanes.filter((one) => one.state === 'ready').length,
          people: agents.length,
          projects: projects.length,
          goals: goals.length,
          tasks: tasks.length,
        },
        more: `${COMMAND} status --json --full gives everything; --lanes adds the lane catalogue`,
      };
      ctx.io.stdout(`${JSON.stringify(short, null, 2)}
`);
      return;
    }
    if (ctx.json) {
      // The full object (P19 point 12): `--full`; the lane catalogue's `canTrim` only with `--lanes`.
      ctx.io.stdout(
        `${JSON.stringify({ daemon, ...(hold ? { hold } : {}), runtime: (await ctx.settings()).runtime, disk, lanes, pools, agents, projects, goals, live, sessions, nest: nestDir(ctx.io.env, ctx.io.homedir, ctx.io.cwd), colonies: await colonyStatuses(ctx), backups: backupNames(ctx.home.dir), tasks, hidden, needsYou, limitChanges, checkup, ...(kept.length > 0 ? { keptCopies: kept } : {}) }, null, 2)}\n`,
      );
      return;
    }
    const fitted = fittedTable(ctx);
    if (options.lanes === true) {
      // Every lane, pool and test task in full (the view before R05 m6).
      // The internal words (lane, pool, daemon, worktree) belong here, not in the everyday view
      // (P30 point 3).
      const out: string[] = [daemonText(daemon, true)];
      if (hold) out.push(stoppedText(hold));
      const diskLine = diskText(disk, sizeText, true);
      if (diskLine) out.push(diskLine);
      for (const one of kept) out.push(`copy kept: ${one.dir} (${one.why})`);
      out.push(...laneTableLines(lanes, fitted));
      out.push(...poolLines(pools, fitted));
      out.push(...agentLines(agents, fitted, minute, true));
      out.push(...projectLines(projects));
      out.push(...goalLines(goals, fitted, true, minute));
      out.push(...liveLines(live, fitted, true));
      out.push(...sessionLines(sessions, fitted));
      out.push(...taskLines(tasks, fitted));
      out.push(...hidden);
      if (checkup > 0) out.push(checkupLine(checkup));
      ctx.io.stdout(out.map((line) => `${line}\n`).join(''));
      return;
    }
    // What matters first (R05 m6): the daemon, what needs you, the work; then the team, and the
    // models one line per tool; the full lane and pool tables are behind `--lanes`.
    const out: string[] = [];
    out.push(...since);
    out.push(daemonText(daemon));
    if (hold) out.push(stoppedText(hold));
    const unknown = (await unknownSettings(ctx.home.dir)).filter((one) => !one.retired);
    if (unknown.length > 0) {
      const [first] = unknown;
      const more = unknown.length > 1 ? `, and ${unknown.length - 1} more` : '';
      out.push(
        `! ${unknownKeyText(first!.file, first!.one)}${more}; \`${COMMAND} doctor\` says more`,
      );
    }
    out.push(...throughLines(limitChanges, new Date().toISOString()));
    if (backlog !== undefined) out.push(backlog);
    if (checkup > 0) out.push(checkupLine(checkup));
    if (needsYou !== null && needsYou > 0) {
      out.push(`needs you: ${needsYou} in your inbox (\`${COMMAND} inbox\`)`);
    }
    if (counts !== null && counts.notes > 0) {
      out.push(`notes: ${counts.notes} in your inbox (\`${COMMAND} inbox\`)`);
    }
    const diskLine = diskText(disk, sizeText);
    if (diskLine) out.push(diskLine);
    for (const one of kept) out.push(`copy kept: ${one.dir} (${one.why})`);
    if (kept.length > 0) {
      out.push(`  \`${COMMAND} worktree remove <folder>\` removes one, unsaved work and all`);
    }
    out.push(...liveLines(live, fitted));
    out.push(...goalLines(goals, fitted, false, minute));
    out.push(...agentLines(agents, fitted, minute));
    out.push(...projectLines(projects));
    out.push(...toolSummaryLines(lanes, pools));
    out.push(...planLines(pools));
    out.push(...budgetGaps);
    out.push(...sessionLines(sessions, fitted));
    out.push(...hidden);
    if (lanes.length > 0) {
      out.push(
        '',
        `\`${COMMAND} status --lanes\` lists every model with how much of its plan is left, and the test tasks`,
      );
    }
    ctx.io.stdout(out.map((line) => `${line}\n`).join(''));
  },
};
