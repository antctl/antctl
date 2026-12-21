// Whether each lane's tool can ask before it changes files or runs commands (P21 part 1, P19 point
// 13): its adapter's `askFlags()` gives flags, not null. `status --lanes` puts it on each lane as
// `asks`, so the console reads it instead of a list fixed to the built-in tools.
import { AskFlagsSchema } from '../adapters/contract.js';
import type { Context } from '../cli/context.js';
import { withHost } from '../cli/host.js';
import { guardedLoader } from '../cli/open.js';
import { HostCallError, callChecked } from '../host/client.js';
import type { Ledger } from '../ledger/ledger.js';

/** What a tool's adapter says about itself for `status --lanes`: what it can trim and whether it asks. */
export interface ToolFacts {
  trim: { base: boolean; tools: string };
  asks: boolean;
}

/**
 * Each tool's trim (P22) and `asks`, by asking its adapter in one short-lived host. An adapter
 * without `askFlags()`, one whose call fails, or no adapter at all, has no ask mode.
 */
export async function toolFacts(
  ctx: Context,
  ledger: Ledger,
  tools: readonly string[],
): Promise<Map<string, ToolFacts>> {
  const { NO_TRIM } = await import('../adapters/contract.js');
  const { trimOf } = await import('../runs/slim.js');
  const loader = guardedLoader(ctx, ledger);
  const out = new Map<string, ToolFacts>();
  await withHost(ctx, async (host) => {
    for (const tool of new Set(tools)) {
      const resolution = await loader.resolve('adapter', tool);
      let asks = false;
      if (resolution) {
        try {
          asks =
            (await callChecked(host, resolution.part, 'askFlags', [], AskFlagsSchema)) !== null;
        } catch (error) {
          if (!(error instanceof HostCallError)) throw error;
        }
      }
      out.set(tool, { trim: resolution ? await trimOf(host, resolution.part) : NO_TRIM, asks });
    }
  });
  return out;
}
