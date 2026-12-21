// Strengths from the scorecard (FR-13.16, ADR-0030 point 11; P10 point 0.12 and phase 6): a
// lane's `strengths` in lanes.toml start as guesses and are corrected by code, with no model, once
// a day in the daemon cycle and after each `antctl rate`. For each lane and kind with at least
// `[scorecard] min_tasks` final tasks in the last 60 days, a pass rate at or above `strong_pass`
// adds the kind to the lane's strengths, and one below `weak_pass` removes it when it's listed. A
// guessed strength that names no kind has no tasks, so it's left alone. An entry you added or
// removed by hand stays as you left it: a kind whose presence differs from the last one antctl
// wrote (its `lane.learned` row, else the lane's first recorded version in lanes.toml) is yours.
// Each change is one line in lanes.toml, recorded as `core` under the file-history lease, and a
// `lane.learned` row with the numbers behind it.
import { AppError } from '../errors.js';
import { setTomlValue } from '../files/toml-edit.js';
import { LANES_FILE, parseLanes, readLanes, type LanesFile } from '../lanes/lanes-file.js';
import { writeLanesHeld } from '../lanes/upkeep.js';
import { LEASES, SCORE_EVENTS, type Ledger, type ScoreFact } from '../ledger/ledger.js';
import type { Settings } from '../settings/settings.js';
import { passes } from './scorecard.js';

/** The span the correction counts tasks in (ADR-0030 point 11). */
export const STRENGTH_DAYS = 60;

/** How often the daemon corrects strengths. */
export const STRENGTH_EVERY_MS = 24 * 60 * 60_000;

/** The daemon's bookkeeping cursor: when it last corrected strengths. */
export const STRENGTHS_CURSOR = 'scorecard.strengths';

const DAY_MS = 24 * 60 * 60_000;

/** How a lane did on a kind of task. */
export interface KindStat {
  lane: string;
  kind: string;
  tasks: number;
  passed: number;
  /** `passed / tasks`, 0 to 1. */
  rate: number;
}

/** A kind added to or removed from a lane's strengths. */
export interface StrengthChange extends KindStat {
  change: 'added' | 'removed';
}

/** What a correction did: its changes, and the ones it left to you. */
export interface StrengthResult {
  changes: StrengthChange[];
  /** Changes the numbers call for on entries you set by hand: never made. */
  yours: StrengthChange[];
  /** Another process held the file-history lease: nothing was done this time. */
  busy?: boolean;
}

/** Each lane and kind's final tasks and passes in `facts`; tasks with no kind are left out. */
export function kindStats(facts: readonly ScoreFact[]): KindStat[] {
  const stats = new Map<string, KindStat>();
  for (const fact of facts) {
    if (fact.kind === null) continue;
    const id = `${fact.lane}\n${fact.kind}`;
    const stat = stats.get(id) ?? {
      lane: fact.lane,
      kind: fact.kind,
      tasks: 0,
      passed: 0,
      rate: 0,
    };
    stat.tasks++;
    if (passes(fact)) stat.passed++;
    stats.set(id, stat);
  }
  for (const stat of stats.values()) stat.rate = stat.passed / stat.tasks;
  return [...stats.values()].sort((a, b) =>
    a.lane === b.lane ? (a.kind < b.kind ? -1 : 1) : a.lane < b.lane ? -1 : 1,
  );
}

/**
 * The changes the numbers call for (pure): a kind added at or above `strongPass`, removed below
 * `weakPass`, with at least `minTasks` tasks; `isYours` says which entries you set by hand.
 */
export function strengthChanges(
  stats: readonly KindStat[],
  lanes: LanesFile,
  rules: Pick<Settings['scorecard'], 'minTasks' | 'strongPass' | 'weakPass'>,
  isYours: (lane: string, kind: string, present: boolean) => boolean = () => false,
): { changes: StrengthChange[]; yours: StrengthChange[] } {
  const changes: StrengthChange[] = [];
  const yours: StrengthChange[] = [];
  for (const stat of stats) {
    const lane = lanes.lanes[stat.lane];
    if (!lane || stat.tasks < rules.minTasks) continue;
    const present = lane.strengths.includes(stat.kind);
    let change: StrengthChange['change'] | undefined;
    if (!present && stat.rate >= rules.strongPass) change = 'added';
    if (present && stat.rate < rules.weakPass) change = 'removed';
    if (change === undefined) continue;
    (isYours(stat.lane, stat.kind, present) ? yours : changes).push({ ...stat, change });
  }
  return { changes, yours };
}

/**
 * Whether each lane's kind was in its strengths when antctl last decided on it: its latest
 * `lane.learned` row's change; else, from the first recorded version of lanes.toml that has the
 * lane, whether its guesses listed it. Undefined when neither is known.
 */
async function lastWritten(
  ledger: Ledger,
  wanted: readonly KindStat[],
): Promise<(lane: string, kind: string) => boolean | undefined> {
  const decided = new Map<string, boolean>();
  for (const row of await ledger.history({ type: SCORE_EVENTS.laneLearned })) {
    const body = row.body as Record<string, unknown>;
    if (typeof body.lane !== 'string' || typeof body.kind !== 'string') continue;
    decided.set(`${body.lane}\n${body.kind}`, body.change === 'added');
  }
  const lanes = new Set(wanted.map((stat) => stat.lane));
  const first = new Map<string, readonly string[]>();
  for (const change of await ledger.fileChanges(LANES_FILE)) {
    if (first.size === lanes.size) break;
    const content = (change.body as Record<string, unknown>).content;
    if (typeof content !== 'string') continue;
    const text = await ledger.getBlob(content);
    if (typeof text !== 'string') continue;
    let file: LanesFile;
    try {
      file = parseLanes(text);
    } catch {
      // A broken version says nothing; a later one may.
      continue;
    }
    for (const lane of lanes) {
      if (!first.has(lane) && file.lanes[lane]) first.set(lane, file.lanes[lane]!.strengths);
    }
  }
  return (lane, kind) => decided.get(`${lane}\n${kind}`) ?? first.get(lane)?.includes(kind);
}

export interface StrengthDeps {
  /** As the harness: the edit and its rows are written as `core`. */
  ledger: Ledger;
  home: string;
  settings: Pick<Settings, 'scorecard'>;
  clock?: (() => number) | undefined;
}

/**
 * Corrects lanes.toml's strengths from the scorecard (FR-13.16): the changes the numbers call for
 * on entries antctl set, each one line, recorded as one change of lanes.toml with a
 * `lane.learned` row each. Skipped while another process holds the file-history lease.
 */
export async function correctStrengths(deps: StrengthDeps): Promise<StrengthResult> {
  const { ledger, home } = deps;
  const now = deps.clock?.() ?? Date.now();
  const since = new Date(now - STRENGTH_DAYS * DAY_MS).toISOString();
  const stats = kindStats(await ledger.scoreFacts({ since }));
  if (stats.length === 0) return { changes: [], yours: [] };
  const lease = await ledger.takeLease(LEASES.fileHistory);
  if (!lease.taken) return { changes: [], yours: [], busy: true };
  try {
    let read;
    try {
      read = await readLanes(home);
    } catch (error) {
      // A broken lanes.toml has no strengths to correct; the command reading it says so.
      if (error instanceof AppError) return { changes: [], yours: [] };
      throw error;
    }
    const written = await lastWritten(ledger, stats);
    const found = strengthChanges(
      stats,
      read.file,
      deps.settings.scorecard,
      (lane, kind, present) => {
        const last = written(lane, kind);
        return last !== undefined && last !== present;
      },
    );
    if (found.changes.length === 0) return found;
    let text = read.text;
    const lists = new Map<string, { previous: string[]; value: string[] }>();
    for (const change of found.changes) {
      const list = lists.get(change.lane) ?? {
        previous: [...read.file.lanes[change.lane]!.strengths],
        value: [...read.file.lanes[change.lane]!.strengths],
      };
      list.value =
        change.change === 'added'
          ? [...list.value, change.kind]
          : list.value.filter((kind) => kind !== change.kind);
      lists.set(change.lane, list);
    }
    for (const [lane, list] of lists) {
      text = setTomlValue(text, ['lanes', lane, 'strengths'], list.value, LANES_FILE);
    }
    await writeLanesHeld(ledger, home, text);
    for (const change of found.changes) {
      const list = lists.get(change.lane)!;
      await ledger.append({
        type: SCORE_EVENTS.laneLearned,
        body: {
          lane: change.lane,
          key: 'strengths',
          kind: change.kind,
          change: change.change,
          tasks: change.tasks,
          passed: change.passed,
          rate: Math.round(change.rate * 1000) / 1000,
          since,
          value: list.value,
          previous: list.previous,
        },
      });
    }
    return found;
  } finally {
    await ledger.releaseLease(LEASES.fileHistory);
  }
}

/**
 * The daemon's daily correction (P10 point 0.12): runs when the last one was a day ago or more,
 * and moves its cursor. Undefined when it isn't due.
 */
export async function dailyStrengths(deps: StrengthDeps): Promise<StrengthResult | undefined> {
  const now = deps.clock?.() ?? Date.now();
  const last = Date.parse((await deps.ledger.cursor(STRENGTHS_CURSOR)) ?? '');
  if (Number.isFinite(last) && now - last < STRENGTH_EVERY_MS) return undefined;
  const result = await correctStrengths(deps);
  if (!result.busy) await deps.ledger.setCursor(STRENGTHS_CURSOR, new Date(now).toISOString());
  return result;
}

/** A change as a line: `refactor added to codex/luna's strengths (9 of 9 passed)`. */
export function changeLine(change: StrengthChange): string {
  return `${change.kind} ${change.change === 'added' ? 'added to' : 'removed from'} ${change.lane}'s strengths (${change.passed} of ${change.tasks} passed)`;
}

/**
 * Each lane's strengths the scorecard added and when, from the `lane.learned` rows: a kind whose
 * latest row added it. What `status` marks as learned.
 */
export async function learnedStrengths(ledger: Ledger): Promise<Map<string, Map<string, string>>> {
  const latest = new Map<string, { added: boolean; at: string }>();
  for (const row of await ledger.history({ type: SCORE_EVENTS.laneLearned })) {
    const body = row.body as Record<string, unknown>;
    if (typeof body.lane !== 'string' || typeof body.kind !== 'string') continue;
    latest.set(`${body.lane}\n${body.kind}`, { added: body.change === 'added', at: row.at });
  }
  const out = new Map<string, Map<string, string>>();
  for (const [id, one] of latest) {
    if (!one.added) continue;
    const [lane, kind] = id.split('\n') as [string, string];
    out.set(lane, (out.get(lane) ?? new Map<string, string>()).set(kind, one.at));
  }
  return out;
}
