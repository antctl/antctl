// The plan of one run's own setup, from the loaded adapters: each says where its tool keeps what you
// and a project set up. Nothing here calls a model.
import { OwnPlacesSchema, type OwnPlaces, type ToolLevel } from '../adapters/contract.js';
import { declaredInstructionFiles } from '../context/build.js';
import type { RepoPlace } from '../context/repo.js';
import { HostCallError, callChecked, type ModHost } from '../host/client.js';
import type { Ledger } from '../ledger/ledger.js';
import { allowedCompanies, outsiders } from '../limits/companies.js';
import type { LoadedPart, PartsLoader } from '../mods/loader.js';
import { SETTINGS_FILE } from '../name.js';
import { planOwn, type OwnInput, type OwnPlan, type OwnToolPlaces } from './plan.js';
import type { OwnSetup } from './setting.js';

/** An adapter's places; undefined when it doesn't say, or its answer can't be used. */
export async function placesOf(host: ModHost, part: LoadedPart): Promise<OwnPlaces | undefined> {
  try {
    return await callChecked(host, part, 'ownSetup', [], OwnPlacesSchema);
  } catch (error) {
    if (error instanceof HostCallError) return undefined;
    throw error;
  }
}

/** Every loaded adapter's places, by its name. */
export async function toolPlaces(host: ModHost, loader: PartsLoader): Promise<OwnToolPlaces[]> {
  const out: OwnToolPlaces[] = [];
  for (const [adapter, resolution] of await loader.effective('adapter')) {
    const section = (resolution.part.manifest.sections.adapter ?? {}) as { tool?: string };
    out.push({
      adapter,
      title: section.tool ?? adapter,
      places: await placesOf(host, resolution.part),
    });
  }
  return out;
}

/**
 * The plan with what its tool servers need: your variables that your own ones name (what a project's
 * name is only said), and without the servers that would open a browser to log in. `yours` is your
 * whole environment.
 */
export async function planWithLogins(
  input: OwnInput,
  yours: NodeJS.ProcessEnv,
  credentials: readonly string[] = [],
): Promise<OwnPlan> {
  const plan = planOwn(input);
  if (!plan.native.some((one) => one.kind === 'server' || one.kind === 'plugin')) return plan;
  const { askingServers, serverVariables } = await import('./logins.js');
  const { env, homedir } = input.where;
  const asks = await askingServers(
    plan.native,
    { ...env, ...serverVariables(plan.native, yours, env, credentials).given },
    homedir,
  );
  const done = asks.length === 0 ? plan : planOwn({ ...input, asks });
  const { given, kept } = serverVariables(done.native, yours, env, credentials);
  const without = kept.map(
    ({ name, variables }) =>
      `${name} (from the project) names ${variables.join(', ')}: not passed on; if you trust this project, add ${variables.length === 1 ? 'it' : 'them'} to extra_environment under [runs] in ${SETTINGS_FILE}`,
  );
  return {
    ...done,
    without: [...done.without, ...without],
    ...(Object.keys(given).length === 0 ? {} : { variables: given }),
  };
}

export interface OwnForRun {
  host: ModHost;
  loader: PartsLoader;
  ledger: Ledger;
  setting: OwnSetup;
  adapter: string;
  level: ToolLevel;
  homedir: string;
  env: Record<string, string>;
  /** Your whole environment; without it nothing is said of logins and variables. */
  yours?: NodeJS.ProcessEnv;
  /** Every known credential's variable: only a grant gives those. */
  credentials?: readonly string[];
  repo?: RepoPlace | undefined;
  project?: string | undefined;
  lane: { vendor: string; run_by?: string | undefined };
}

export async function ownForRun(input: OwnForRun): Promise<OwnPlan> {
  const out = input.project
    ? outsiders(await allowedCompanies(input.ledger, input.project), input.lane)
    : [];
  const plan: OwnInput = {
    setting: input.setting,
    tools: input.setting === 'none' ? [] : await toolPlaces(input.host, input.loader),
    adapter: input.adapter,
    level: input.level,
    where: { homedir: input.homedir, env: input.env, repo: input.repo },
    instructionFiles: await declaredInstructionFiles(input.loader),
    ...(out.length > 0
      ? {
          projectHidden: `project ${input.project}'s own setup is left out: its allowed vendors leave out ${out.join(' and ')}`,
        }
      : {}),
  };
  return input.yours ? planWithLogins(plan, input.yours, input.credentials) : planOwn(plan);
}
