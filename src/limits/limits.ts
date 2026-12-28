// Reading limits (FR-03.04, ADR-0009 §1, §5; P05 points 0.8, 0.9): the current ones are worked out
// from their rows on every read, never from a cache, each row checked first. An agent's own limits
// are its rows; the keys counted over a creation tree (`budget`, `max_parallel`, `disk_budget`)
// set on a creator above it hold for it too, as one limit on that creator.
import { parseAgentRef, type CreatorRef } from '../agents/names.js';
import { LIMIT_EVENTS, writtenAt, type HistoryRow, type Ledger } from '../ledger/ledger.js';
import { bothLimits, inheritedValue, isLimitKey, keyInherit, type LimitValue } from './keys.js';
import type { Setter } from './rules.js';

/** One limit as it holds now. */
export interface LimitEntry {
  key: string;
  value: LimitValue;
  setter: Setter;
  /** The row that set it, and when. */
  row: string;
  seq: number;
  at: string;
  /** The row of a tightening it followed from, when it cascaded (P05 point 0.8). */
  via?: string;
  /** The agent it was copied from: its creator at creation, or a creator above in a cascade. */
  inheritedFrom?: string;
  /** The retired setter it passed from (P05 point 0.13). */
  passedFrom?: Setter;
}

/** A key counted over a creation tree, set on a creator above (ADR-0009 §5). */
export interface TreeLimit {
  key: string;
  value: LimitValue;
  /** The creator it's set on. */
  on: string;
  setter: Setter;
}

/** Applies one limit row to `limits`. */
function apply(limits: Map<string, LimitEntry>, row: HistoryRow): void {
  const body = row.body as Record<string, unknown>;
  const key = typeof body.key === 'string' ? body.key : undefined;
  if (key === undefined || !isLimitKey(key)) return;
  if (row.type === LIMIT_EVENTS.removed) {
    limits.delete(key);
    return;
  }
  if (row.type === LIMIT_EVENTS.passed) {
    // A retired setter's limit passes on (P05 point 0.13): same value, a new setter.
    const held = limits.get(key);
    if (held && held.setter === body.from && typeof body.to === 'string') {
      limits.set(key, { ...held, setter: body.to as Setter, passedFrom: held.setter });
    }
    return;
  }
  const entry: LimitEntry = {
    key,
    value: body.value as LimitValue,
    setter: (typeof body.setter === 'string' ? body.setter : 'you') as Setter,
    row: row.id,
    seq: row.seq,
    at: writtenAt(row),
  };
  if (typeof body.via === 'string') entry.via = body.via;
  if (typeof body.inherited_from === 'string') entry.inheritedFrom = body.inherited_from;
  limits.set(key, entry);
}

/**
 * The current limits of each of `targets`, from their checked rows; with `until` (ISO-8601), the
 * limits in force then, from the rows written by that time (ADR-0010 point 4).
 */
export async function limitsOf(
  ledger: Ledger,
  targets: readonly string[],
  until?: string,
): Promise<Map<string, Map<string, LimitEntry>>> {
  const out = new Map(targets.map((target) => [target, new Map<string, LimitEntry>()]));
  for (const row of await ledger.limitRows(targets)) {
    if (until !== undefined && writtenAt(row) > until) continue;
    const target = (row.body as { target?: unknown }).target;
    const limits = typeof target === 'string' ? out.get(target) : undefined;
    if (limits) apply(limits, row);
  }
  return out;
}

/** The current limits of one target (`person:<name>`, `process:<name>` or `project:<name>`). */
export async function currentLimits(
  ledger: Ledger,
  target: string,
): Promise<Map<string, LimitEntry>> {
  return (await limitsOf(ledger, [target])).get(target)!;
}

/** The creators above `name`, nearest first, as far as an agent created them. */
export async function creatorsAbove(ledger: Ledger, name: string): Promise<string[]> {
  const above: string[] = [];
  let creator: CreatorRef | undefined = await ledger.creator(name);
  while (creator !== undefined && creator !== 'you' && !above.includes(creator)) {
    above.push(creator);
    const next = parseAgentRef(creator);
    creator = next ? await ledger.creator(next.name) : undefined;
  }
  return above;
}

/** The tree-counted keys set on the creators above `name` (ADR-0009 §5). */
export async function treeLimits(ledger: Ledger, name: string): Promise<TreeLimit[]> {
  const above = await creatorsAbove(ledger, name);
  return treeLimitsFrom(above, await limitsOf(ledger, above));
}

/** `treeLimits` of each of `names`, with the creators and their limits each read once. */
export async function treeLimitsOf(
  ledger: Ledger,
  names: readonly string[],
): Promise<Map<string, TreeLimit[]>> {
  const creators = new Map((await ledger.agents()).map((one) => [one.name, one.creator]));
  const above = new Map(names.map((name) => [name, chainAbove(creators, name)]));
  const limits = await limitsOf(ledger, [...new Set([...above.values()].flat())]);
  return new Map([...above].map(([name, chain]) => [name, treeLimitsFrom(chain, limits)]));
}

/** `creatorsAbove` from every agent's creator, read already. */
function chainAbove(creators: ReadonlyMap<string, CreatorRef>, name: string): string[] {
  const above: string[] = [];
  let creator = creators.get(name);
  while (creator !== undefined && creator !== 'you' && !above.includes(creator)) {
    above.push(creator);
    const next = parseAgentRef(creator);
    creator = next ? creators.get(next.name) : undefined;
  }
  return above;
}

function treeLimitsFrom(
  above: readonly string[],
  limits: ReadonlyMap<string, ReadonlyMap<string, LimitEntry>>,
): TreeLimit[] {
  const out: TreeLimit[] = [];
  for (const on of above) {
    for (const entry of limits.get(on)!.values()) {
      if (keyInherit(entry.key) === 'tree') {
        out.push({ key: entry.key, value: entry.value, on, setter: entry.setter });
      }
    }
  }
  return out;
}

/**
 * What a creation of `creator` gets of its limits (FR-03.06, FR-14.08): each copied key, and one
 * hop less `max_depth`; the tree-counted keys stay one limit on the creator.
 */
export function inheritedLimits(creator: ReadonlyMap<string, LimitEntry>): Map<string, LimitValue> {
  const out = new Map<string, LimitValue>();
  for (const entry of creator.values()) {
    const value = inheritedValue(entry.key, entry.value);
    if (value !== undefined) out.set(entry.key, value);
  }
  return out;
}

/**
 * The limits a process running as a person is held to: its own and the person's, the tighter of
 * each key (ADR-0009 §4, FR-01.09). The running-as grant comes with the grants.
 */
export function bothAgents(
  own: ReadonlyMap<string, LimitValue>,
  person: ReadonlyMap<string, LimitValue>,
): Map<string, LimitValue> {
  const out = new Map<string, LimitValue>();
  for (const key of new Set([...own.keys(), ...person.keys()])) {
    const value = bothLimits(key, own.get(key), person.get(key));
    if (value !== undefined) out.set(key, value);
  }
  return out;
}

/** The values of `limits`, by key. */
export function values(limits: ReadonlyMap<string, LimitEntry>): Map<string, LimitValue> {
  return new Map([...limits].map(([key, entry]) => [key, entry.value]));
}

/** Every `budget` set on a person, process or project now. */
export async function budgetsSet(ledger: Ledger): Promise<{ on: string; value: LimitValue }[]> {
  const targets = [
    ...(await ledger.agents()).filter((one) => one.retiredAt === null).map((one) => one.ref),
    ...(await ledger.projects()).map((one) => `project:${one.name}`),
  ];
  const limits = await limitsOf(ledger, targets);
  return targets.flatMap((on) => {
    const entry = limits.get(on)?.get('budget');
    return entry ? [{ on, value: entry.value }] : [];
  });
}
