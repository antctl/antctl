// What is ready on this computer, for the first screen, and whether anything would wait for the
// background helper: both asked only when the UI has a use for them.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { nameOf } from '../adapters/facts.js';
import { AGENT_FOLDERS, FLOWS_FOLDER, SETTINGS_FILES } from '../agents/files.js';
import { readLanes, TIERS } from '../lanes/lanes-file.js';
import type { Ledger } from '../ledger/ledger.js';
import { NAMED_ORDER } from '../sessions/outside.js';
import type { ReadyHere } from './first-screen.js';

/** A model's family from its lane's name, with no version: `Haiku`, `Luna`, `Gemini`. */
export function familyOf(lane: string): string | undefined {
  const id = lane.slice(lane.lastIndexOf('/') + 1).toLowerCase();
  const found =
    /(opus|sonnet|haiku|fable)/.exec(id)?.[1] ??
    /^gpt-[\d.]+-([a-z]+)$/.exec(id)?.[1] ??
    /^(gemini)-/.exec(id)?.[1];
  return found === undefined ? undefined : found.charAt(0).toUpperCase() + found.slice(1);
}

/** The tools with a ready model, and the family of the cheapest one that has a name to say. */
export async function readyHere(ledger: Ledger, home: string): Promise<ReadyHere> {
  const { file } = await readLanes(home);
  const states = await ledger.laneStates();
  const ready = Object.entries(file.lanes).filter(([name]) => states.get(name)?.state === 'ready');
  const rank = (tool: string): number => {
    const at = NAMED_ORDER.indexOf(tool);
    return at < 0 ? NAMED_ORDER.length : at;
  };
  const tools = [...new Set(ready.map(([, lane]) => lane.tool))].sort(
    (a, b) => rank(a) - rank(b) || a.localeCompare(b),
  );
  const tier = (name: string): number => TIERS.indexOf(name as (typeof TIERS)[number]);
  // The cheapest first; a Claude name among equals, the one most people know.
  const small = ready
    .filter(([, lane]) => lane.tier === 'cheap' || lane.tier === 'mid')
    .sort(([, a], [, b]) => tier(b.tier) - tier(a.tier) || rank(a.tool) - rank(b.tool));
  const family = small.map(([name]) => familyOf(name)).find((one) => one !== undefined);
  return { tools: tools.map(nameOf), ...(family === undefined ? {} : { family }) };
}

/** True when a file in the colony says it starts by itself: a schedule, or an event. */
function startsByItself(home: string): boolean {
  const says = (file: string, what: RegExp): boolean => {
    try {
      return what.test(readFileSync(file, 'utf8'));
    } catch {
      return false;
    }
  };
  const names = (folder: string): string[] =>
    existsSync(folder) ? readdirSync(folder).filter((one) => !/^[._]/.test(one)) : [];
  const flows = path.join(home, FLOWS_FOLDER);
  const processes = path.join(home, AGENT_FOLDERS.process);
  return (
    names(flows).some((one) =>
      says(path.join(flows, one), /^\s*when\b\s*[=:]|^\[when\]|^\s*\/\/\s*starts:/m),
    ) ||
    names(processes).some((one) =>
      says(
        path.join(processes, one, SETTINGS_FILES.process),
        /^\s*(when\.)?(schedule|events)\s*=/m,
      ),
    )
  );
}

/** Whether anything runs, waits its turn or is scheduled, so a stopped background helper matters. */
export async function helperNeeded(ledger: Ledger, home: string): Promise<boolean> {
  if (startsByItself(home)) return true;
  // A sleeping agent waits for you to wake it, not for the helper.
  if ((await ledger.kept()).some((one) => one.state === 'on')) return true;
  for (const state of ['starting', 'running', 'draining'] as const) {
    if ((await ledger.flowRuns({ state })).length > 0) return true;
  }
  return (await ledger.tasks()).some((task) =>
    ['queued', 'running', 'waiting-quota'].includes(task.state),
  );
}
