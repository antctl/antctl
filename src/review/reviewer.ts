// The tool's own reviewer, as its adapter says it. An adapter that says nothing has none, and its
// runs get antctl's review text.
import { ReviewerSchema, type Reviewer } from '../adapters/contract.js';
import { HostCallError, callChecked, type ModHost } from '../host/client.js';
import type { LoadedPart } from '../mods/loader.js';

export async function reviewerOf(
  deps: { host: ModHost },
  tool: { part: LoadedPart },
): Promise<Reviewer> {
  try {
    return await callChecked(deps.host, tool.part, 'reviewer', [], ReviewerSchema);
  } catch (error) {
    if (error instanceof HostCallError) return null;
    throw error;
  }
}
