// What takes over when an agent's model can't be used. Nothing named: any equal model
// (`similar.ts`), of any company unless `fallback_any_vendor = false` was written. Something
// named (`fallback = [models]`, a group, or `"none"`; `fallback_lanes` with names is a list) is
// never broken: the work waits rather than go elsewhere. The nearest saying wins as a whole: the
// job (`assign --fallback`) or the flow's step, the agent, the project, everything (`[runs]
// fallback` in antctl.toml). Limits stand above all of them.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { projectDir, PROJECT_FILE, settingsPath } from '../agents/files.js';
import { parseAgentRef } from '../agents/names.js';
import { readTextFile } from '../files/text.js';
import { parseToml } from '../files/toml.js';
import type { Ledger } from '../ledger/ledger.js';
import { COMMAND, SETTINGS_FILE } from '../name.js';
import type { LanesFile } from './lanes-file.js';
import { resolveLane } from './resolve.js';

/** `fallback` as a file, a job or a step writes it: models, a group's name, or `"none"`. */
export type FallbackValue = string | readonly string[];

export const NO_FALLBACK = 'none';

/** What was said: these models only, this group only, or none. */
export type Said = { lanes: string[] } | { group: string } | { none: true };

/**
 * What a `fallback` value, else a `fallback_lanes` list, says; undefined when neither says
 * anything (an empty list is nothing said).
 */
export function saidOf(value: unknown, list?: unknown): Said | undefined {
  const names = (one: unknown): string[] =>
    Array.isArray(one) ? one.filter((item): item is string => typeof item === 'string') : [];
  if (typeof value === 'string' && value !== '') {
    if (value === NO_FALLBACK) return { none: true };
    // A model is `<tool>/<model>`; any other word is a group's name.
    return value.includes('/') ? { lanes: [value] } : { group: value };
  }
  const lanes = names(value).length > 0 ? names(value) : names(list);
  return lanes.length > 0 ? { lanes } : undefined;
}

/** What a saying is in a pick request; nothing said is an empty list. */
export function askedOf(
  said: Said | undefined,
  lanes?: LanesFile,
): { fallbacks: string[]; group?: string; none?: boolean } {
  if (!said) return { fallbacks: [] };
  if ('none' in said) return { fallbacks: [], none: true };
  if ('group' in said) return { fallbacks: [], group: said.group };
  return {
    fallbacks: lanes ? said.lanes.map((one) => fullName(lanes, one)) : said.lanes,
  };
}

/** A short form of a model's name in full; the text itself when it names none or several. */
export function fullName(lanes: LanesFile, text: string): string {
  try {
    return resolveLane(lanes.lanes, text);
  } catch {
    return text;
  }
}

/** A settings file's table; empty when it isn't there or can't be read. */
async function tableOf(file: string): Promise<Record<string, unknown>> {
  if (!existsSync(file)) return {};
  try {
    return parseToml(await readTextFile(file), file) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** What an agent's own file says; `tier` is a process's. */
export async function agentFallback(
  home: string,
  agent: string | null | undefined,
): Promise<{ said?: Said; anyVendor?: boolean; tier?: string; tools?: string; lane?: string }> {
  // `lane` is a person's `default_lane`, else a process's `lane`.
  const ref = parseAgentRef(agent ?? '');
  if (!ref) return {};
  const table = await tableOf(path.join(home, ...settingsPath(ref.kind, ref.name).split('/')));
  const said = saidOf(table.fallback, table.fallback_lanes);
  return {
    ...(said ? { said } : {}),
    ...(typeof table.fallback_any_vendor === 'boolean'
      ? { anyVendor: table.fallback_any_vendor }
      : {}),
    ...(typeof table.tier === 'string' ? { tier: table.tier } : {}),
    ...(typeof table.tools === 'string' ? { tools: table.tools } : {}),
    ...(typeof table.default_lane === 'string'
      ? { lane: table.default_lane }
      : typeof table.lane === 'string'
        ? { lane: table.lane }
        : {}),
  };
}

/** The nearest saying of the fallbacks of a run; undefined when nothing anywhere names any. */
export async function fallbackSaid(
  deps: { ledger: Ledger; home: string },
  input: {
    /** The run's task; its creation says what the job or the flow's step said. */
    task?: string | null | undefined;
    agent?: string | null | undefined;
    project?: string | null | undefined;
    /** `[runs] fallback` of antctl.toml. */
    everywhere?: FallbackValue | undefined;
  },
): Promise<Said | undefined> {
  if (input.task) {
    const created = (await deps.ledger.taskCreated(input.task))?.body as
      { fallback?: unknown } | undefined;
    const said = saidOf(created?.fallback);
    if (said) return said;
  }
  const own = (await agentFallback(deps.home, input.agent)).said;
  if (own) return own;
  if (input.project) {
    const table = await tableOf(path.join(projectDir(deps.home, input.project), PROJECT_FILE));
    const said = saidOf(table.fallback);
    if (said) return said;
  }
  return saidOf(input.everywhere);
}

/** Whether another company's equal models may take over: the task's, else the person's, else the setting's. */
export function anyVendorOf(
  task: boolean | undefined,
  person: boolean | undefined,
  setting: boolean | undefined,
): boolean {
  return task ?? person ?? setting ?? true;
}

/**
 * Why a list of named fallbacks can't help: all its models are on the plan of the agent's own, so
 * they are empty when it is. Undefined for a list that can.
 */
export function uselessList(
  lanes: LanesFile,
  own: string | undefined,
  named: readonly string[],
): string | undefined {
  const pool = own === undefined ? undefined : lanes.lanes[fullName(lanes, own)]?.pool;
  if (pool === undefined || named.length === 0) return undefined;
  if (named.some((one) => lanes.lanes[fullName(lanes, one)]?.pool !== pool)) return undefined;
  return `its fallbacks (${named.join(', ')}) are all on the plan of its own model, so they can't help when that is empty; they stay as they are (\`${COMMAND} person set <name> --no-fallbacks\` lets any equal model take over)`;
}

/** What a waiting task adds when another company has a model it could use. */
export const ANY_VENDOR_HINT = `another company has a ready model, but fallback_any_vendor = false keeps it with its own (lift it with \`${COMMAND} lane other-companies on\`, or for one job \`${COMMAND} assign --fallback\`; a person.toml may say it too, else ${SETTINGS_FILE})`;
