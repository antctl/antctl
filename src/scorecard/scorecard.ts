// The scorecard (FR-13.14, FR-13.15, ADR-0030 point 11; P10 points 0.10 and 0.11): built in core
// from the ledger's caches with plain queries, no model and no modification host. A task counts
// once it's final, under the lane, effort and person of the run that ended it, its kind (none
// counts under none) and its goal's project. A task passes when it's `done` and you didn't rate it
// `bad`; one you rated `good` passes whatever its state. Per group: tasks, passes, the pass rate,
// `failed` reports, reviews that asked for changes, redo turns, `stuck` and `interrupted` runs,
// time and quota (weighted usage). The effort hint is the lowest effort whose last `streak` tasks of
// a kind on a lane all passed; it's shown, never applied.
import { EFFORTS, effortUsed, type Effort } from '../lanes/effort.js';
import type { LanesFile } from '../lanes/lanes-file.js';
import type { Ledger, ScoreFact, TaskRow } from '../ledger/ledger.js';
import { usageTokens } from './tokens.js';
import type { Settings } from '../settings/settings.js';

/** What a scorecard can be grouped by (`antctl stats --by`). */
export const GROUPINGS = ['lane', 'effort', 'person', 'kind', 'project'] as const;
export type Grouping = (typeof GROUPINGS)[number];

/** `antctl stats`'s grouping when none is given. */
export const DEFAULT_GROUPING: readonly Grouping[] = ['lane', 'effort', 'person', 'kind'];

/** The label of a group with no value, e.g. a task with no kind. */
export const NONE = 'none';

/** True when a final task passes (FR-13.14, FR-13.15): your rating outweighs everything. */
export function passes(fact: Pick<ScoreFact, 'state' | 'rating'>): boolean {
  if (fact.rating === 'good') return true;
  if (fact.rating === 'bad') return false;
  return fact.state === 'done';
}

/** A fact's value for `by`. */
export function valueOf(fact: ScoreFact, by: Grouping): string {
  switch (by) {
    case 'lane':
      return fact.lane;
    case 'effort':
      return fact.effort ?? NONE;
    case 'person':
      return fact.person;
    case 'kind':
      return fact.kind ?? NONE;
    case 'project':
      return fact.project ?? NONE;
  }
}

/** One group of the scorecard. */
export interface ScoreGroup {
  /** Its value for each grouping, in the order asked. */
  key: Partial<Record<Grouping, string>>;
  tasks: number;
  passed: number;
  /** `passed / tasks`, 0 to 1. */
  passRate: number;
  /** `failed` reports of its tasks' runs. */
  failed: number;
  /** Reviews of its tasks that asked for changes. */
  changes: number;
  redos: number;
  stuck: number;
  interrupted: number;
  /** Its tasks' turns' time, in ms. */
  ms: number;
  /** Its tasks' tokens, as every place a person reads counts them (FR-13.22). */
  quota: number;
  /** Tasks you rated. */
  rated: number;
}

/**
 * The scorecard of `facts` grouped by `by` (every combination that occurs), sorted by its key.
 */
export function scorecard(facts: readonly ScoreFact[], by: readonly Grouping[]): ScoreGroup[] {
  const groups = new Map<string, ScoreGroup>();
  for (const fact of facts) {
    const values = by.map((one) => valueOf(fact, one));
    const id = JSON.stringify(values);
    let group = groups.get(id);
    if (!group) {
      group = {
        key: Object.fromEntries(by.map((one, at) => [one, values[at]!])),
        tasks: 0,
        passed: 0,
        passRate: 0,
        failed: 0,
        changes: 0,
        redos: 0,
        stuck: 0,
        interrupted: 0,
        ms: 0,
        quota: 0,
        rated: 0,
      };
      groups.set(id, group);
    }
    group.tasks++;
    if (passes(fact)) group.passed++;
    if (fact.rating !== null) group.rated++;
    group.failed += fact.failed;
    group.changes += fact.changes;
    group.redos += fact.redos;
    group.stuck += fact.stuck;
    group.interrupted += fact.interrupted;
    group.ms += fact.ms;
    group.quota += usageTokens(fact.usage);
  }
  for (const group of groups.values()) group.passRate = group.passed / group.tasks;
  return [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, group]) => group);
}

/** How much finished work was checked (P71 point 6); a flow's steps are left out, since a flow has its own checks. */
export interface CheckCounts {
  passed: number;
  failed: number;
  notChecked: number;
  /** Its agent handed in no report. */
  noReport: number;
  /** Its report names a file that wasn't there. */
  fileMissing: number;
}

export function checkCounts(facts: readonly ScoreFact[]): CheckCounts {
  const counts = { passed: 0, failed: 0, notChecked: 0, noReport: 0, fileMissing: 0 };
  for (const fact of facts) {
    if (fact.checked === null || fact.checked === undefined || fact.kind === 'ask') continue;
    if (fact.checked === 'passed') counts.passed++;
    else if (fact.checked === 'failed') counts.failed++;
    else if (fact.state === 'done') counts.notChecked++;
    if (fact.noReport === true) counts.noReport++;
    if (fact.missing === true) counts.fileMissing++;
  }
  return counts;
}

/**
 * The effort hint for `kind` on `lane` (FR-13.14, P10 point 0.11): the lowest effort whose last
 * `streak` final tasks of that kind on that lane all passed; undefined when none has. A task with
 * no kind gets no hint: tasks of no kind say nothing about each other.
 */
export function effortHint(
  facts: readonly ScoreFact[],
  kind: string | null | undefined,
  lane: string,
  streak: number,
): Effort | undefined {
  if (kind === null || kind === undefined) return undefined;
  for (const effort of EFFORTS) {
    // Facts come oldest first: the last `streak` at this effort.
    const last = facts
      .filter((fact) => fact.kind === kind && fact.lane === lane && fact.effort === effort)
      .slice(-streak);
    if (last.length === streak && last.every(passes)) return effort;
  }
  return undefined;
}

/** The hint as people see it: `docs on codex/luna: low has passed the last 3`. */
export function hintText(kind: string, lane: string, effort: Effort, streak: number): string {
  return `${kind} on ${lane}: ${effort} has passed the last ${streak}`;
}

/**
 * The hint for a task of `kind` on `lane` at `asked`, when the lowest effort that kept passing is
 * lower than the one asked (P10 point 0.11); undefined otherwise.
 */
export function hintBelow(
  facts: readonly ScoreFact[],
  input: { kind: string | null | undefined; lane: string; asked: Effort; streak: number },
): string | undefined {
  const effort = effortHint(facts, input.kind, input.lane, input.streak);
  if (effort === undefined || EFFORTS.indexOf(effort) >= EFFORTS.indexOf(input.asked)) {
    return undefined;
  }
  return hintText(input.kind!, input.lane, effort, input.streak);
}

/**
 * Every lane's hint for `kind` (P10 point 0.8): what the assigner of a task that keeps failing
 * sees beside the move-up line, so it can pick an effort or a lane.
 */
export function laneHints(
  facts: readonly ScoreFact[],
  kind: string | null | undefined,
  streak: number,
): string[] {
  if (kind === null || kind === undefined) return [];
  const lanes = [...new Set(facts.filter((fact) => fact.kind === kind).map((fact) => fact.lane))];
  const hints: string[] = [];
  for (const lane of lanes.sort()) {
    const effort = effortHint(facts, kind, lane, streak);
    if (effort !== undefined) hints.push(hintText(kind, lane, effort, streak));
  }
  return hints;
}

/**
 * The hint line for each of `tasks` (P10 point 0.11): for a task with a kind and a lane, when the
 * lowest effort that kept passing for its kind on its lane is lower than the level its effort
 * (or `defaultEffort`) uses there. What `assign` and `plan` print beside each task.
 */
export async function taskHints(
  ledger: Ledger,
  tasks: readonly Pick<TaskRow, 'kind' | 'lane' | 'effort'>[],
  lanes: LanesFile,
  settings: Pick<Settings, 'runs' | 'scorecard'>,
): Promise<string[]> {
  const asking = tasks.filter((task) => task.kind !== null && task.lane !== null);
  if (asking.length === 0) return [];
  const facts = await ledger.scoreFacts();
  const hints: string[] = [];
  for (const task of asking) {
    const asked = task.effort ?? settings.runs.effort;
    const hint = hintBelow(facts, {
      kind: task.kind,
      lane: task.lane!,
      asked: effortUsed(asked, lanes.lanes[task.lane!]?.efforts) ?? asked,
      streak: settings.scorecard.streak,
    });
    if (hint !== undefined && !hints.includes(hint)) hints.push(hint);
  }
  return hints;
}
