// The models of a flow's agents, for `flow explain` and a start: who each step runs on and who
// takes over from it.
import { agentFallback, fullName } from '../lanes/fallback.js';
import type { LanesFile } from '../lanes/lanes-file.js';
import type { About } from '../lanes/fallback-words.js';
import type { Ledger } from '../ledger/ledger.js';
import { parseFlow } from '../flows/parse.js';
import { plainCode } from '../flows/script/constants.js';
import { formOf } from '../flows/script/header.js';

export type FlowAgent = About & { name: string; step: string };

/** A step's `who`, as an agent or a model; undefined for any other, or one with no model. */
async function aboutOf(
  ledger: Ledger,
  home: string,
  lanes: LanesFile,
  who: string,
  step: { lane?: unknown; fallback?: unknown },
): Promise<About | undefined> {
  const name = who.replace(/^(person|process):/, '');
  const row = (await ledger.agents()).find((one) => one.name === name && one.retiredAt === null);
  const agent = row ? row.ref : undefined;
  const named = typeof step.lane === 'string' ? step.lane : undefined;
  const lane = named ?? (agent ? (await agentFallback(home, agent)).lane : who);
  const full = lane === undefined ? undefined : fullName(lanes, lane);
  if (full === undefined || lanes.lanes[full] === undefined) return undefined;
  return { agent, lane: full, said: step.fallback };
}

/** Each step's agent in a flow's text; a script's, the ones it names in plain sight. */
export async function flowAgents(
  ledger: Ledger,
  home: string,
  lanes: LanesFile,
  from: { source: string; origin: string },
  project?: string | null,
): Promise<FlowAgent[]> {
  const steps: { id: string; who: string; lane?: unknown; fallback?: unknown }[] = [];
  if (formOf(from.source) === 'script') {
    const code = plainCode(from.source);
    for (const pattern of [/\bwho:\s*['"`]([^'"`$]+)['"`]/g, /\bopen\(\s*['"`]([^'"`$]+)['"`]/g]) {
      for (const match of code.matchAll(pattern)) steps.push({ id: match[1]!, who: match[1]! });
    }
  } else {
    for (const step of parseFlow(from.source, from.origin).steps) {
      const { who, lane, fallback } = step.raw;
      if (typeof who === 'string' && who !== 'you') {
        steps.push({ id: step.id, who, lane, fallback });
      }
    }
  }
  const out: FlowAgent[] = [];
  for (const step of steps) {
    const about = await aboutOf(ledger, home, lanes, step.who, step);
    if (about) out.push({ ...about, project, name: step.who, step: step.id });
  }
  return out;
}
