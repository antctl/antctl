// Who may repair a flow script, when the owner named nobody to lead it and no person started it: only
// a model the script itself names, so a script of cheap models never gets a costly run nobody chose.
// Pure.
import { outsiders } from '../../limits/companies.js';
import { isCapped } from '../../lanes/caps.js';
import { fullName, NO_FALLBACK } from '../../lanes/fallback.js';
import type { PickFacts } from '../../lanes/pick.js';
import { actorOfWho, OWN_KINDS, type ScriptCall } from './calls.js';
import { namedIn } from './static.js';

/** Who leads, and who may take over from it. */
export interface Lead {
  who: string;
  fallback?: ScriptCall['fallback'];
}

/**
 * The strongest of the script's own models that is ready now, with its others as the only ones that
 * may take over; undefined when none is ready. Any level may lead.
 */
export function leadAmong(input: {
  source: string;
  /** The calls made so far: a name worked out while the script runs is only here. */
  calls: readonly ScriptCall[];
  facts: Pick<PickFacts, 'lanes' | 'states' | 'pools'>;
  /** The model each person and process runs on, by name. */
  runsOn: ReadonlyMap<string, string>;
  /** The project's companies; undefined when none limits them. */
  allowed: readonly string[] | undefined;
  /** The tool of the session that started the run. */
  tool: string | undefined;
}): Lead | undefined {
  const { facts, allowed, tool } = input;
  const { lanes } = facts.lanes;
  // In the order named: what is written in the script first, then what only its calls say.
  const names = [
    ...namedIn(input.source),
    ...input.calls.flatMap((call) => (OWN_KINDS.has(call.kind) ? [] : (call.who ?? []))),
  ];
  const models = new Set<string>();
  for (const name of names) {
    const actor = actorOfWho(name);
    let own: string | undefined;
    if (actor.kind === 'lane') own = actor.name;
    else if (actor.kind === 'person' || actor.kind === 'process') {
      own = input.runsOn.get(actor.name);
    }
    if (own === undefined) continue;
    const model = fullName(facts.lanes, own);
    const lane = lanes[model];
    if (lane !== undefined && outsiders(allowed, lane).length === 0) models.add(model);
  }
  const rank = (model: string): number => {
    const lane = lanes[model]!;
    const strength = lane.tier === 'strong' ? 0 : lane.tier === 'mid' ? 1 : 2;
    return strength * 2 + (lane.tool === tool ? 0 : 1);
  };
  const order = [...models].sort((a, b) => rank(a) - rank(b));
  const who = order.find(
    (model) =>
      !isCapped(facts.lanes, model) &&
      facts.states.get(model)?.state === 'ready' &&
      facts.pools.get(lanes[model]!.pool)?.state !== 'out',
  );
  if (who === undefined) return undefined;
  const others = order.filter((model) => model !== who);
  // Never an empty list: that says nothing, and then any equal model could take over.
  return { who, fallback: others.length > 0 ? others : NO_FALLBACK };
}
