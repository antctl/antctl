import { DetectPlanSchema } from '../adapters/contract.js';
import { HostCallError, callChecked } from '../host/client.js';
import type { Ledger } from '../ledger/ledger.js';
import { agentToolPrograms } from './confirm.js';
import type { Context } from './context.js';
import { withHost } from './host.js';
import { guardedLoader } from './open.js';

/**
 * The agent tools' program names, from each adapter's `detect` plan (ADR-0009 §8, P05 point 0.4):
 * the typed confirmation refuses under any of them. An adapter that fails to answer is left out.
 */
export async function toolProgramNames(ctx: Context, ledger: Ledger): Promise<string[]> {
  const loader = guardedLoader(ctx, ledger);
  const adapters = await loader.effective('adapter');
  return withHost(ctx, async (host) => {
    const programs = [];
    for (const resolution of adapters.values()) {
      try {
        const plan = await callChecked(host, resolution.part, 'detect', [], DetectPlanSchema);
        programs.push(plan.program);
      } catch (error) {
        if (!(error instanceof HostCallError)) throw error;
      }
    }
    return agentToolPrograms(programs);
  });
}
