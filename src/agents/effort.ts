// The effort a run asks for (ADR-0017, FR-08.23, P69): the nearest one named wins. What the start, the
// retry or the flow's step names is on the task; else the person's or process's own (`effort` in
// its settings file); else `[runs] effort`. Every place that needs it asks here.
import path from 'node:path';
import { readTextFile } from '../files/text.js';
import { effortAtMost, isEffort, type Effort } from '../lanes/effort.js';
import { parsePersonToml, parseProcessToml, settingsPath } from './files.js';
import type { AgentInfo } from './load.js';
import { parseAgentRef } from './names.js';

/** The effort for `agent`'s run when its settings are at hand. */
export function effortFor(
  named: Effort | null | undefined,
  agent: Pick<AgentInfo, 'person' | 'process'> | undefined,
  fallback: Effort,
): Effort {
  return named ?? agent?.person?.effort ?? agent?.process?.effort ?? fallback;
}

/** The effort for a task's run, its owner's settings read as they are now; unreadable ones name none. */
export async function effortOfTask(
  home: string,
  task: { owner: string | null; effort: Effort | null },
  fallback: Effort,
): Promise<Effort> {
  if (task.effort !== null) return task.effort;
  const ref = parseAgentRef(task.owner ?? '');
  if (!ref) return fallback;
  const rel = settingsPath(ref.kind, ref.name);
  try {
    const text = await readTextFile(path.join(home, ...rel.split('/')));
    const settings =
      ref.kind === 'person' ? parsePersonToml(text, rel) : parseProcessToml(text, rel);
    return settings.effort ?? fallback;
  } catch {
    return fallback;
  }
}

/** Why an agent can't have `effort` as its own: it's above its `max_effort`, so no run would start. */
export function effortAboveLimit(
  effort: Effort | undefined,
  limits: readonly { key: string; value: unknown }[],
): string | undefined {
  if (effort === undefined) return undefined;
  const cap = limits.find(
    (limit) =>
      limit.key === 'max_effort' && isEffort(limit.value) && !effortAtMost(effort, limit.value),
  );
  return cap && `the effort ${effort} is above its limit max_effort = ${String(cap.value)}`;
}
