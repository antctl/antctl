// Whether a ready setup fits this machine now: enough vendors among your ready lanes, version
// control where it needs it, and a model for every slot. Pure.
import type { PickFacts } from '../lanes/pick.js';
import { COMMAND } from '../name.js';
import { notReady, pickModels } from './pick.js';
import type { Setup } from './read.js';

function withoutVendorRules(slots: Setup['setup']['models']): Setup['setup']['models'] {
  return Object.fromEntries(
    Object.entries(slots).map(([name, { tier, for: does }]) => [name, { tier, for: does }]),
  );
}

export function setupFit(
  setup: Setup,
  facts: PickFacts,
  git: boolean,
  named: Record<string, string> = {},
): { fits: boolean; missing: string[]; fixes: string[]; models: Record<string, string> } {
  const picked = pickModels(facts, setup.setup.models, named);
  const vendors = new Set(
    Object.entries(facts.lanes.lanes)
      .filter(([name, lane]) => lane.vendor !== 'unknown' && notReady(facts, name) === undefined)
      .map(([, lane]) => lane.vendor),
  );
  const needed = setup.setup.needs.vendors ?? 1;
  // One vendor is any lane, so only two or more is something to lack.
  const short = needed > 1 && vendors.size < needed;
  // What the slots would get if no vendor had to differ: those it fills fail for the vendors only.
  const anyVendor = short
    ? pickModels(facts, withoutVendorRules(setup.setup.models), named).models
    : {};
  const missing: string[] = [];
  /** What to do about each of `missing`, in the same order. */
  const fixes: string[] = [];
  if (short) {
    const words = ['second', 'third', 'fourth'][needed - 2];
    missing.push(words ? `needs a ${words} vendor` : `needs ${needed} vendors`);
    fixes.push(
      `connect another vendor's agent tool (\`${COMMAND} doctor\`) or resume one (\`${COMMAND} lane resume <tool>\`)`,
    );
  }
  if (setup.setup.needs.git === true && !git) {
    missing.push('needs version control (git)');
    fixes.push('run it in a folder under git (`git init` makes one)');
  }
  for (const one of picked.missing) {
    if (Object.hasOwn(anyVendor, one.slot)) continue;
    missing.push(one.what);
    fixes.push(one.fix);
  }
  return { fits: missing.length === 0, missing, fixes, models: picked.models };
}
