// Asking the agent tools for their models, for the check-up: only reads, and no lane is added.
import { detectTool, type ToolReport } from '../adapters/detect.js';
import type { ModHost } from '../host/client.js';
import type { LanesFile } from '../lanes/lanes-file.js';
import type { PartsLoader } from '../mods/loader.js';

/** Asks each tool that has a model in lanes.toml. */
export async function askTools(
  loader: PartsLoader,
  lanes: LanesFile,
  options: {
    host: ModHost;
    env: NodeJS.ProcessEnv;
    baseEnvironment: readonly string[];
    signal?: AbortSignal;
  },
): Promise<ToolReport[]> {
  const tools = new Set(Object.values(lanes.lanes).map((lane) => lane.tool));
  if (tools.size === 0) return [];
  const adapters = await loader.effective('adapter');
  return Promise.all(
    [...tools].sort().flatMap((tool) => {
      const part = adapters.get(tool)?.part;
      return part ? [detectTool(tool, part, options)] : [];
    }),
  );
}
