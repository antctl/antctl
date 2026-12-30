// The reviewer's lanes (ADR-0015 points 3–4, FR-06.15, FR-08.21; P08 point 0.14): one list,
// built with the lane picker's own filters, that whoever assigns a review picks from. It starts
// from the reviewer's `default_lane` and what takes over from it (the named models, else the equal
// ones) and keeps the lanes the review can use: ready, within both
// sides' `allowed_lanes` and the project's `allowed_vendors`, with the reviewer's abilities, within
// `max_effort`. Of these, the lanes of a vendor that isn't the author's are offered; when there are
// none, a different model of the author's vendor (`same_vendor`), of the nearest level when nothing
// is named and no equal one can. A model named for this review is looked at whatever its level. A
// lane of the author's own model is never offered, and one whose plan is used up comes last.
//
// A review with no person and no model named starts from the model that did the work instead: the
// equal models of other vendors, the plan with the most room first; then their other models, the
// nearest level first; then, when none of those can, the author's vendor's, the same way.
import {
  byItself,
  fallbackOrder,
  planFull,
  reviewProblem,
  TIER_RANK,
  unusable,
  type PickFacts,
} from './pick.js';
import type { PickRequest } from './pick.js';
import type { Lane, Tier } from './lanes-file.js';
import type { Ledger } from '../ledger/ledger.js';
import { reviewVerdict } from '../reports/types.js';

export interface ReviewLanes {
  /** The lanes offered, in the order tried; the first is taken when none is named. */
  offered: string[];
  /** No lane of another vendor could take it: the offer is the author's vendor's other models. */
  sameVendor: boolean;
  /** Every lane looked at and not offered, with why. */
  left: { lane: string; why: string }[];
  /** The author's vendors and models (ADR-0015 point 2). */
  vendors: readonly string[];
  models: readonly string[];
}

/**
 * The lanes a review of work written on `author`'s vendors and models may use, for the review task
 * `request` describes (its lane the reviewer's default lane, its fallbacks the reviewer's); `given`
 * is the lane named for this review. `did` is the lane that did the work, given only for a review
 * with no person and no lane named.
 */
export function reviewLanes(
  facts: PickFacts,
  request: Omit<PickRequest, 'review'>,
  author: { vendors: readonly string[]; models: readonly string[] },
  given?: string,
  did?: string,
): ReviewLanes {
  const own = facts.lanes.lanes[request.lane];
  const tierCap = request.low && own ? TIER_RANK[own.tier] : undefined;
  const usable: string[] = [];
  const left: { lane: string; why: string }[] = [];
  const seen = new Set<string>();
  const look = (names: readonly string[]): void => {
    for (const name of names) {
      if (seen.has(name)) continue;
      seen.add(name);
      const why = unusable(facts, request, name, tierCap);
      // A probing pool's gate is busy only for now: the review waits for it like any task.
      if (why && !why.busy) left.push({ lane: name, why: why.why });
      else usable.push(name);
    }
  };
  // Models named to take over are the ones looked at, as for any review.
  const byLevel = did !== undefined && request.fallbacks.length === 0;
  const level = byLevel ? facts.lanes.lanes[did]?.tier : own?.tier;
  if (byLevel) {
    const others = (lane: Lane): boolean => !author.vendors.includes(lane.vendor);
    const used = (name: string): number => facts.percents?.get(facts.lanes.lanes[name]!.pool) ?? 0;
    look(
      fallbackOrder(facts, { ...request, lane: did, none: false })
        .filter((name) => others(facts.lanes.lanes[name]!))
        .sort((a, b) => used(a) - used(b)),
    );
    if (request.group === undefined) look(nearestOf(facts, others, level, true));
  } else {
    look([
      ...(request.lane === '' ? [] : [request.lane]),
      ...fallbackOrder(facts, request),
      ...(given !== undefined && facts.lanes.lanes[given] ? [given] : []),
    ]);
  }
  const pass = (sameVendor: boolean): string[] =>
    usable.filter(
      (name) =>
        reviewProblem(facts.lanes.lanes[name]!, { task: '', ...author, sameVendor }) === null,
    );
  const other = pass(false);
  const sameVendor = other.length === 0;
  const widen = byLevel
    ? request.group === undefined
    : pass(true).length === 0 && byItself(request);
  if (sameVendor && widen) {
    const authors = (lane: Lane): boolean => author.vendors.includes(lane.vendor);
    look(nearestOf(facts, authors, level, byLevel));
  }
  const full = (name: string): number => Number(planFull(facts, name, request.paidUse === true));
  const offered = (sameVendor ? pass(true) : other).sort((a, b) => full(a) - full(b));
  for (const name of usable) {
    if (offered.includes(name)) continue;
    const lane = facts.lanes.lanes[name]!;
    left.push({
      lane: name,
      why:
        reviewProblem(lane, { task: '', ...author, sameVendor }) ??
        `its vendor ${lane.vendor} wrote the work under review`,
    });
  }
  return { offered, sameVendor, left, vendors: author.vendors, models: author.models };
}

/**
 * The lanes `of` takes, those nearest to `tier` first, the stronger of two as near; with `byRoom`,
 * the plan with the most room first among those of one level.
 */
function nearestOf(
  facts: PickFacts,
  of: (lane: Lane) => boolean,
  tier: Tier | undefined,
  byRoom: boolean,
): string[] {
  const from = tier === undefined ? 0 : TIER_RANK[tier];
  const far = (lane: Lane): number => Math.abs(TIER_RANK[lane.tier] - from);
  const used = (lane: Lane): number => (byRoom ? (facts.percents?.get(lane.pool) ?? 0) : 0);
  return Object.entries(facts.lanes.lanes)
    .filter(([, lane]) => of(lane))
    .sort(
      ([, a], [, b]) =>
        far(a) - far(b) || TIER_RANK[b.tier] - TIER_RANK[a.tier] || used(a) - used(b),
    )
    .map(([name]) => name);
}

/** The list as `assign --reviews` prints it. */
export function reviewLaneLines(task: string, list: ReviewLanes, picked?: string): string[] {
  const lines = [
    `review of task ${task}, written on ${list.vendors.join(', ') || 'no lane yet'}${list.models.length > 0 ? ` (${list.models.join(', ')})` : ''}:`,
  ];
  lines.push(
    `  offered: ${list.offered.join(', ') || 'none'}${list.sameVendor && list.offered.length > 0 ? " (no other vendor's lane can take it: another model of the author's vendor)" : ''}`,
  );
  for (const one of list.left) lines.push(`  left out: ${one.lane} (${one.why})`);
  if (picked !== undefined) {
    lines.push(`  picked: ${picked}${list.sameVendor ? ', same company as the writer' : ''}`);
  }
  return lines;
}

/** A review task as `status` and `task <id>` show it (ADR-0015 points 4–5). */
export interface ReviewStatus {
  /** The task it reviews. */
  of: string;
  sameVendor: boolean;
  /** Its verdicts, one per commit reviewed, from its runs' reports, oldest first. */
  verdicts: { sha: string; verdict: 'approve' | 'changes-requested' }[];
}

/** Where it's kept that a task's latest run was a look by the writer's own company. */
const sameCompanyCursor = (task: string): string => `same-company:${task}`;

/** Notes, as a look's run starts, whether it went to the writer's company. */
export async function noteCompany(ledger: Ledger, task: string, same: boolean): Promise<void> {
  if (!same && (await ledger.cursor(sameCompanyCursor(task))) === undefined) return;
  await ledger.setCursor(sameCompanyCursor(task), same ? 'writer' : 'other');
}

/** True when `task`'s look, to come from another company, went to the writer's. */
export async function wentToWriters(ledger: Ledger, task: string): Promise<boolean> {
  return (await ledger.cursor(sameCompanyCursor(task))) === 'writer';
}

/** `task`'s review, when its assignment named one with `--reviews`. */
export async function reviewStatus(
  ledger: Ledger,
  task: string,
): Promise<ReviewStatus | undefined> {
  const created = ((await ledger.taskCreated(task))?.body ?? {}) as Record<string, unknown>;
  if (typeof created.reviews !== 'string') return undefined;
  const verdicts: ReviewStatus['verdicts'] = [];
  for (const run of await ledger.runs(task)) {
    for (const output of (await ledger.report(run.id))?.outputs ?? []) {
      const verdict = output.type === 'review' ? reviewVerdict(output.value) : undefined;
      if (verdict) verdicts.push(verdict);
    }
  }
  const sameVendor = created.same_vendor === true || (await wentToWriters(ledger, task));
  return { of: created.reviews, sameVendor, verdicts };
}

/** A review as one line: what it reviews, on which vendor, and its verdicts. */
export function reviewText(review: ReviewStatus, short: (id: string) => string): string {
  // With no commit the verdict names the reviewed task's id, which the line already has.
  const verdicts = review.verdicts.map((one) =>
    review.of.endsWith(one.sha) ? one.verdict : `${one.verdict} ${one.sha.slice(0, 12)}`,
  );
  return `reviews task ${short(review.of)}${review.sameVendor ? ' (same company as the writer)' : ''}: ${verdicts.join(', ') || 'no verdict yet'}`;
}
