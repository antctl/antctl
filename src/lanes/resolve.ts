// One lane, one name (P50): a lane is stored as `<tool>/<model>`, and a person may give a shorter
// form that names one lane only. Every place that reads a lane name from a person goes through here.
import { UsageError } from '../errors.js';
import { COMMAND } from '../name.js';
import type { Lane } from './lanes-file.js';

/**
 * The full name of the lane `text` stands for: the exact name; else the one lane whose model id is
 * `text`, or whose name without its tool's own `<tool>/` is. `text` itself when no lane matches, so
 * the caller's own "no such lane" error still says it. Several lanes matching is a usage error that
 * lists them.
 */
export function resolveLane(
  lanes: Readonly<Record<string, Pick<Lane, 'tool' | 'model'>>>,
  text: string,
): string {
  if (text in lanes) return text;
  const found = Object.entries(lanes)
    .filter(([name, lane]) => lane.model === text || name.slice(lane.tool.length + 1) === text)
    .map(([name]) => name);
  if (found.length === 0) return text;
  if (found.length === 1) return found[0]!;
  throw new UsageError(`"${text}" could mean ${found.length} models: ${found.join(', ')}`, {
    fix: `give the whole name, e.g. ${found[0]}; \`${COMMAND} status\` lists the models`,
  });
}
