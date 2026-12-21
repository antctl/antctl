// Turning a run's abilities on (P08 point 0.4; FR-04.03, FR-03.03, ADR-0017): at each start the
// harness resolves the agent's abilities, and the ones they need, into one list of needs; refuses
// the start when a program isn't on the PATH or a required credential isn't held; works out each
// declared limit's value (the agent's limit, else the key's default) for `${limit.<key>}`; and,
// once the run's folder is known, fills every placeholder so the adapter gets plain argv and
// variables. Nothing here starts anything.
import type { RunNeeds } from '../adapters/contract.js';
import { parseAgentRef, type AgentRef } from '../agents/names.js';
import { holds } from '../grants/grants.js';
import type { Ledger } from '../ledger/ledger.js';
import { heldLimits } from '../limits/check-data.js';
import { bothLimits, declaredName, type LimitValue } from '../limits/keys.js';
import type { PartsLoader } from '../mods/loader.js';
import { placeholdersIn } from '../mods/manifest.js';
import { COMMAND } from '../name.js';
import { resolveProgram } from '../proc/resolve.js';
import { declareLoadedKeys, keysOf } from './load.js';
import { browserServer, type BrowserNeed } from '../browser/server.js';
import { resolveNeeds, type Needs } from './needs.js';

/** A run's needs, resolved and checked, before its folder is known. */
export interface PreparedNeeds {
  needs: Needs;
  /** Each declared key's value as text, by its full name (`<ability>.<key>`). */
  limits: Record<string, string>;
  /** The run's browser (ADR-0016), once it's made ready; its profile is `${browser_profile}`. */
  browser?: Omit<BrowserNeed, 'profile'> | undefined;
}

/** A limit's value as an ability gets it: a list joined with commas, anything else as text. */
export function limitText(value: LimitValue): string {
  if (Array.isArray(value)) return value.join(',');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

export interface PrepareInput {
  agent: AgentRef;
  /** The abilities it was given (a bare lane's: those its assignment names). */
  abilities: readonly string[];
  project?: string | undefined;
  /** A bare lane's credentials: those its assignment names (FR-09.20). */
  credentials?: readonly string[] | undefined;
}

export interface PrepareDeps {
  ledger: Ledger;
  loader: PartsLoader;
  /** The environment runs get their PATH from (the allow-listed part of yours). */
  env: NodeJS.ProcessEnv;
}

/**
 * The run's needs, or why it can't start (P08 point 0.4): an ability that isn't there or a loop, a
 * program not found on the PATH, a required credential the agent doesn't hold.
 */
export async function prepareNeeds(
  deps: PrepareDeps,
  input: PrepareInput,
): Promise<{ prepared: PreparedNeeds } | { refused: string }> {
  const parts = await deps.loader.effective('ability', input.project);
  const resolved = resolveNeeds(parts, input.abilities);
  if ('problem' in resolved) return { refused: resolved.problem };
  const { needs } = resolved;
  for (const program of needs.programs) {
    if (!resolveProgram({ command: program }, deps.env)) {
      return {
        refused: `its abilities need the program ${program}, which isn't found on the PATH (\`${COMMAND} doctor\` checks it)`,
      };
    }
  }
  if (needs.requiredCredentials.length > 0) {
    const held = new Set<string>();
    if (input.agent === 'bare') {
      for (const name of input.credentials ?? []) held.add(name);
    } else {
      const holding = await holds(deps.ledger, input.agent);
      for (const grant of [...holding.own, ...holding.fromPerson]) {
        if (grant.kind === 'credential') held.add(grant.name);
      }
    }
    const missing = needs.requiredCredentials.filter((name) => !held.has(name));
    if (missing.length > 0) {
      const who = parseAgentRef(input.agent)?.name ?? 'the bare lane';
      return {
        refused: `its abilities need the credential ${missing.join(', ')}, which ${who} doesn't hold (\`${COMMAND} grant ${who} credential ${missing[0]}\`)`,
      };
    }
  }
  // Each declared key of the abilities on: the agent's limit (the tightest it's held to), else the
  // key's declared default, else nothing (FR-03.03).
  await declareLoadedKeys(deps.loader);
  const held = input.agent === 'bare' ? [] : await heldLimits(deps.ledger, input.agent);
  const limits: Record<string, string> = {};
  for (const ability of needs.abilities) {
    const resolution = parts.get(ability);
    if (!resolution) continue;
    for (const key of keysOf(resolution)) {
      const name = declaredName(ability, key.key);
      let value: LimitValue | undefined;
      for (const entry of held) {
        if (entry.key === name) value = bothLimits(name, value, entry.value);
      }
      value ??= key.default;
      if (value !== undefined) limits[name] = limitText(value);
    }
  }
  return { prepared: { needs, limits } };
}

/** What the placeholders of a run's tool servers stand for, once its folder is known. */
export interface Places {
  node: string;
  app: string;
  task_folder: string;
  browser_profile: string;
}

/**
 * `text` with every placeholder filled: one of `places`, or `${limit.<key>}` as `ability`'s
 * declared key's value (empty with none).
 */
function fill(
  text: string,
  ability: string,
  places: Places,
  limits: Readonly<Record<string, string>>,
): string {
  return text.replace(/\$\{([^}]*)\}/g, (_, placeholder: string) => {
    const limit = /^limit\.(.+)$/.exec(placeholder);
    if (limit) return limits[declaredName(ability, limit[1]!)] ?? '';
    return (places as unknown as Record<string, string>)[placeholder] ?? '';
  });
}

/**
 * The needs as the adapter gets them (`RunSpec.needs`): each tool server's program, arguments and
 * variables filled in, an argument that was only a placeholder with nothing to stand for left out.
 */
export function runNeeds(prepared: PreparedNeeds, places: Places): RunNeeds {
  const { needs, limits } = prepared;
  const browser = prepared.browser
    ? [browserServer({ ...prepared.browser, profile: places.browser_profile }, places)]
    : [];
  return {
    servers: needs.servers
      .map((server) => {
        const argv = server.command
          .map((arg) => ({ arg, filled: fill(arg, server.ability, places, limits) }))
          .filter(
            ({ arg, filled }) =>
              !(filled === '' && placeholdersIn(arg).length === 1 && /^\$\{[^}]*\}$/.test(arg)),
          )
          .map(({ filled }) => filled);
        const env = Object.fromEntries(
          Object.entries(server.env).map(([name, value]) => [
            name,
            fill(value, server.ability, places, limits),
          ]),
        );
        return { name: server.ability, command: argv[0] ?? '', args: argv.slice(1), env };
      })
      .concat(browser),
    web: needs.web,
    browser: needs.browser,
    adapters: needs.adapters,
  };
}
