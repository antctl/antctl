// What each adapter can turn on (FR-08.16, ADR-0017, P08 point 0.4): its `supports()`, asked
// through the modification host. A lane whose adapter lacks a kind of need an agent's abilities
// have is never picked for that agent.
import { SupportsSchema } from '../adapters/contract.js';
import { HostCallError, callChecked, type ModHost } from '../host/client.js';
import type { PartsLoader } from '../mods/loader.js';
import type { NeedKind } from './needs.js';

/** Each adapter's kinds of need, by its name (the lanes' `tool`); one whose call failed is left out. */
export async function adapterSupports(
  host: ModHost,
  loader: PartsLoader,
): Promise<Map<string, NeedKind[]>> {
  const out = new Map<string, NeedKind[]>();
  for (const [name, resolution] of await loader.effective('adapter')) {
    try {
      out.set(name, await callChecked(host, resolution.part, 'supports', [], SupportsSchema));
    } catch (error) {
      // An adapter that can't answer is judged when its run starts, not here.
      if (!(error instanceof HostCallError)) throw error;
    }
  }
  return out;
}
