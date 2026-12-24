// Picks the models of a ready setup's slots from the lanes you have ready: the slot's tier first,
// and, where a slot asks for it, a vendor other than an earlier slot's. Pure.
import { UsageError } from '../errors.js';
import type { SetupTable } from '../example/manifest.js';
import { capAllows, capOf, capWhy } from '../lanes/caps.js';
import type { Lane } from '../lanes/lanes-file.js';
import { TIER_RANK, type PickFacts } from '../lanes/pick.js';
import { COMMAND } from '../name.js';

export interface Missing {
  slot: string;
  what: string;
  fix: string;
}

export interface Picks {
  /** Each filled slot's lane. */
  models: Record<string, string>;
  missing: Missing[];
}

type Slots = SetupTable['models'];
type Slot = Slots[string];

const UNKNOWN_VENDOR = 'unknown';

/** Why no setup can use `name` now, or undefined when it is ready. */
export function notReady(facts: PickFacts, name: string): string | undefined {
  const lane = Object.hasOwn(facts.lanes.lanes, name) ? facts.lanes.lanes[name] : undefined;
  if (!lane) return "it isn't in lanes.toml";
  const cap = capOf(facts.lanes, lane.tool);
  if (!capAllows(cap, lane.tier)) return capWhy(lane.tool, cap, lane.tier);
  const state = facts.states.get(name)?.state;
  if (state !== 'ready') return `it is ${state ?? 'unchecked'}`;
  const pool = facts.pools.get(lane.pool)?.state;
  if (pool === 'out') return `pool ${lane.pool} is out of quota`;
  if (pool === 'probing') return `pool ${lane.pool} is still being checked for quota`;
  if (lane.tier === 'unconfirmed') return 'its tier is unconfirmed';
  return undefined;
}

/** The ready lanes a slot may be given by itself, best first. */
function inOrder(facts: PickFacts, slot: Slot): [string, Lane][] {
  const base = TIER_RANK[slot.tier];
  return Object.entries(facts.lanes.lanes)
    .filter(([name, lane]) => {
      if (notReady(facts, name) !== undefined) return false;
      const up = TIER_RANK[lane.tier] - base;
      if (lane.tier === 'strong' && slot.tier !== 'strong') return false;
      return up === 0 || up === 1;
    })
    .sort(
      // The sort is stable, so equals keep the file's order.
      ([, a], [, b]) => TIER_RANK[a.tier] - TIER_RANK[b.tier] || a.weight - b.weight,
    );
}

/** Whether `lane` may fill `slot` beside the lanes chosen for earlier slots. */
function apart(lane: Lane, slot: Slot, chosen: ReadonlyMap<string, Lane>): boolean {
  const other = slot.other_vendor_than;
  return other === undefined || chosen.get(other)?.vendor !== lane.vendor;
}

export function pickModels(facts: PickFacts, slots: Slots, named: Record<string, string>): Picks {
  const names = Object.keys(slots);
  for (const slot of Object.keys(named)) {
    if (!names.includes(slot)) {
      throw new UsageError(`there's no model slot named "${slot}"`, {
        fix: names.length === 0 ? 'it asks for no model' : `its slots: ${names.join(', ')}`,
      });
    }
  }
  /** Slots whose vendor has to be told apart from another's. */
  const compared = new Set<string>();
  for (const [name, slot] of Object.entries(slots)) {
    if (slot.other_vendor_than === undefined) continue;
    compared.add(name).add(slot.other_vendor_than);
  }
  const usable = (slot: string, lane: Lane): boolean =>
    !compared.has(slot) || lane.vendor !== UNKNOWN_VENDOR;

  const candidates = names.map((slot): [string, Lane][] => {
    const asked = Object.hasOwn(named, slot) ? named[slot] : undefined;
    const list: [string, Lane][] =
      asked === undefined
        ? inOrder(facts, slots[slot]!)
        : notReady(facts, asked) === undefined
          ? [[asked, facts.lanes.lanes[asked]!]]
          : [];
    const vendors = new Set<string>();
    // Only the vendor matters to other slots: the first lane of each stands for the rest.
    return list.filter(([, lane]) => {
      if (!usable(slot, lane) || vendors.has(lane.vendor)) return false;
      vendors.add(lane.vendor);
      return true;
    });
  });

  // Depth first, in the order above: the first way that fills the most slots wins.
  let best = new Map<string, [string, Lane]>();
  const taken = new Map<string, [string, Lane]>();
  const chosen = new Map<string, Lane>();
  const search = (at: number): void => {
    if (taken.size + names.length - at <= best.size) return;
    const slot = names[at];
    if (slot === undefined) {
      best = new Map(taken);
      return;
    }
    let placed = false;
    for (const [name, lane] of candidates[at]!) {
      if (!apart(lane, slots[slot]!, chosen)) continue;
      placed = true;
      taken.set(slot, [name, lane]);
      chosen.set(slot, lane);
      search(at + 1);
      taken.delete(slot);
      chosen.delete(slot);
    }
    // A model you named is left out only when it can't go beside the earlier ones.
    if (!placed || !Object.hasOwn(named, slot)) search(at + 1);
  };
  search(0);

  const models: Record<string, string> = {};
  const missing: Missing[] = [];
  const connect = `connect an agent tool (\`${COMMAND} doctor\`) or resume one (\`${COMMAND} lane resume <tool>\`)`;
  for (const [at, slot] of names.entries()) {
    const found = best.get(slot);
    if (found) {
      models[slot] = found[0];
      continue;
    }
    const wanted = slots[slot]!;
    const other = wanted.other_vendor_than;
    const vendor = other === undefined ? undefined : best.get(other)?.[1].vendor;
    const fix = `name a model with --model ${slot}=<model>, or ${connect}`;
    const asked = Object.hasOwn(named, slot) ? named[slot] : undefined;
    if (asked !== undefined) {
      // Ready and of a known vendor, so only the vendor rule is left.
      const why =
        notReady(facts, asked) ??
        (candidates[at]!.length === 0
          ? "its vendor is unknown, so it can't be told apart from another"
          : `it is of the same vendor (${vendor}) as the ${other}`);
      missing.push({ slot, what: `${asked} can't be the ${slot}: ${why}`, fix });
      continue;
    }
    let which = '';
    if (vendor !== undefined && candidates[at]!.length > 0) {
      which = ` of another vendor than the ${other}'s`;
    } else if (candidates[at]!.length === 0 && inOrder(facts, wanted).length > 0) {
      which = ' of a known vendor';
    }
    missing.push({
      slot,
      what: `no ${wanted.tier} model${which} is ready for the ${slot} (${wanted.for})`,
      fix,
    });
  }
  return { models, missing };
}
