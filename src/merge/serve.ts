// A run's `antctl merge` call, served by the process serving the run (ADR-0014 §1, FR-06.13;
// P08 point 0.12): it came over the run's pipe, so the caller is the run's agent. Only an agent with
// the `pull-requests` ability (or one its abilities need) may merge; anyone else is refused and
// recorded. The run's host credential, when it was given one under `GH_TOKEN`, is used for the
// host's calls, so the merge is made as the agent's identity on the host (FR-06.16).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { resolveNeeds } from '../abilities/needs.js';
import { agentDir, parsePersonToml, parseProcessToml, SETTINGS_FILES } from '../agents/files.js';
import { parseAgentRef } from '../agents/names.js';
import type { RunIdentity } from '../cli/caller.js';
import { knownCredentials, type CredentialValues } from '../credentials/values.js';
import { AppError } from '../errors.js';
import type { HostDeps } from '../host-api/requests.js';
import type { PartsLoader } from '../mods/loader.js';
import { mayMerge, mergeTask, refreshRules } from './merge.js';
import { rulesText } from './rules.js';

/** The variable a host credential is passed under. */
export const HOST_TOKEN_ENV = 'GH_TOKEN';

export interface MergeServeDeps extends HostDeps {
  loader: PartsLoader;
  credentials?: CredentialValues;
}

/** What a merge call asks: a merge, or the rules of a project read again. */
export interface MergeAsk {
  target: string;
  commit?: string;
  rules?: string;
}

/** The abilities an agent has, the ones they need included; none for a bare lane. */
export async function agentAbilities(
  deps: Pick<MergeServeDeps, 'home' | 'loader'>,
  agent: string,
  project?: string,
): Promise<string[]> {
  const ref = parseAgentRef(agent);
  if (!ref) return [];
  const file = path.join(agentDir(deps.home, ref.kind, ref.name), SETTINGS_FILES[ref.kind]);
  let names: string[];
  try {
    const text = readFileSync(file, 'utf8');
    names =
      ref.kind === 'person'
        ? parsePersonToml(text, file).abilities
        : parseProcessToml(text, file).abilities;
  } catch {
    return [];
  }
  const resolved = resolveNeeds(await deps.loader.effective('ability', project), names);
  return 'needs' in resolved ? resolved.needs.abilities : names;
}

/** The run's host credential's value, when it was given one under `GH_TOKEN`. */
async function runToken(deps: MergeServeDeps, run: string): Promise<string | undefined> {
  if (!deps.credentials) return undefined;
  const given = (await deps.ledger.run(run))?.credentials ?? [];
  for (const known of await knownCredentials(deps.ledger, deps.home)) {
    if (known.env === HOST_TOKEN_ENV && given.includes(known.name)) {
      return deps.credentials.get(known.name)?.value;
    }
  }
  return undefined;
}

/** Serves a run's merge call: who may, then the merge or the rules. */
export async function serveMerge(
  deps: MergeServeDeps,
  identity: RunIdentity,
  ask: MergeAsk,
): Promise<{
  status: string;
  text: string;
  task?: string;
  commit?: string;
  mergedAs?: string;
}> {
  const agent = identity.agent ?? 'bare';
  const project = identity.task
    ? ((await deps.ledger.task(identity.task))?.project ?? undefined)
    : undefined;
  const abilities = await agentAbilities(deps, agent, project);
  const refused = await mayMerge(deps.ledger, agent, abilities, ask.rules ?? ask.target);
  if (refused) return { status: 'refused', text: refused };
  try {
    if (ask.rules !== undefined) {
      return { status: 'rules', text: rulesText(ask.rules, await refreshRules(deps, ask.rules)) };
    }
    const token = await runToken(deps, identity.run);
    const result = await mergeTask(deps, {
      by: agent,
      target: ask.target,
      ...(ask.commit === undefined ? {} : { commit: ask.commit }),
      ...(token === undefined ? {} : { token }),
    });
    return {
      status: result.status,
      text: result.text,
      task: result.task,
      ...(result.commit ? { commit: result.commit } : {}),
      ...(result.mergedAs ? { mergedAs: result.mergedAs } : {}),
    };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return { status: 'refused', text: error.message };
  }
}
