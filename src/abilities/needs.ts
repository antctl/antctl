// An agent's abilities as one list of needs (P08 point 0.4; FR-04.03, ADR-0005 point 3): each of
// its abilities and the ones they need, in order, merged into the tool servers, programs, browser,
// web and credentials they need. A loop, or an ability that isn't there, is a load problem: the
// agent can't run with it (FR-01.03).
import type { Resolution } from '../mods/loader.js';
import { COMMAND } from '../name.js';

/** A tool server an ability needs the agent tool to start, as its manifest writes it. */
export interface ServerNeed {
  /** The ability it's for; it's the server's name in the tool's config. */
  ability: string;
  /** Program and arguments, with placeholders not filled yet (`${node}`, `${limit.<key>}`, …). */
  command: string[];
  env: Record<string, string>;
}

/** What every kind of need an adapter may support is called (FR-08.16, ADR-0017). */
export const NEED_KINDS = ['program', 'tool-server', 'browser', 'credential', 'web'] as const;
export type NeedKind = (typeof NEED_KINDS)[number];

export interface Needs {
  /** Every ability turned on: those given, then the ones they need, each once. */
  abilities: string[];
  servers: ServerNeed[];
  /** Programs that must be found on the PATH. */
  programs: string[];
  browser: boolean;
  /** The browser's extra capabilities (`browser_caps`), e.g. `vision` for computer use. */
  browserCaps: string[];
  /** The agent tool's own web tools are on. */
  web: boolean;
  /** Credential names used when the agent holds them. */
  credentials: string[];
  /** Credential names it can't work without. */
  requiredCredentials: string[];
  /** Each ability's data for adapters (`[adapters.<adapter>]`), by ability. */
  adapters: Record<string, Record<string, unknown>>;
}

/** The needs of no ability at all. */
export function noNeeds(): Needs {
  return {
    abilities: [],
    servers: [],
    programs: [],
    browser: false,
    browserCaps: [],
    web: false,
    credentials: [],
    requiredCredentials: [],
    adapters: {},
  };
}

interface NeedsSection {
  server?: { command: string[]; env?: Record<string, string> };
  programs?: string[];
  browser?: boolean;
  browser_caps?: string[];
  web?: boolean;
  credentials?: string[];
  required_credentials?: string[];
  abilities?: string[];
}

/** An ability's `[needs]`, as its manifest writes it. */
export function needsOf(resolution: Resolution): NeedsSection {
  return (resolution.part.manifest.sections.needs ?? {}) as NeedsSection;
}

const add = (list: string[], items: readonly string[] | undefined): void => {
  for (const item of items ?? []) if (!list.includes(item)) list.push(item);
};

/**
 * `names` and the abilities they need, merged into one list of needs (P08 point 0.4); or the
 * problem: an ability that isn't there, or abilities that need each other in a loop.
 */
export function resolveNeeds(
  abilities: ReadonlyMap<string, Resolution>,
  names: readonly string[],
): { needs: Needs } | { problem: string } {
  const needs = noNeeds();
  const done = new Set<string>();
  const visit = (name: string, path: readonly string[]): string | undefined => {
    if (path.includes(name)) {
      return `abilities ${[...path.slice(path.indexOf(name)), name].join(' → ')} need each other in a loop`;
    }
    if (done.has(name)) return undefined;
    const found = abilities.get(name);
    if (!found) {
      const by = path.at(-1);
      // The valid names, so a wrong one is fixed from the error alone (P30 point 3).
      const valid = [...abilities.keys()].sort();
      const names = valid.length > 0 ? `; the abilities are ${valid.join(', ')}` : '';
      return by === undefined
        ? `there's no ability "${name}"${names} (see \`${COMMAND} mods\`)`
        : `ability "${by}" needs "${name}", and there's no such ability${names} (see \`${COMMAND} mods\`)`;
    }
    const section = needsOf(found);
    // Its own needs come first, then the abilities it needs, so the order is stable.
    done.add(name);
    needs.abilities.push(name);
    if (section.server) {
      needs.servers.push({
        ability: name,
        command: [...section.server.command],
        env: { ...section.server.env },
      });
    }
    add(needs.programs, section.programs);
    needs.browser ||= section.browser === true || (section.browser_caps ?? []).length > 0;
    add(needs.browserCaps, section.browser_caps);
    needs.web ||= section.web === true;
    add(needs.credentials, section.credentials);
    add(needs.requiredCredentials, section.required_credentials);
    const adapters = found.part.manifest.sections.adapters;
    if (typeof adapters === 'object' && adapters !== null) {
      needs.adapters[name] = adapters as Record<string, unknown>;
    }
    for (const needed of section.abilities ?? []) {
      const why = visit(needed, [...path, name]);
      if (why) return why;
    }
    return undefined;
  };
  for (const name of names) {
    const why = visit(name, []);
    if (why) return { problem: why };
  }
  return { needs };
}

/** The kinds of need `needs` holds, for checking an adapter's `supports` (FR-08.16). */
export function needKinds(needs: Needs): NeedKind[] {
  const kinds: NeedKind[] = [];
  if (needs.programs.length > 0) kinds.push('program');
  if (needs.servers.length > 0) kinds.push('tool-server');
  if (needs.browser) kinds.push('browser');
  if (needs.credentials.length > 0 || needs.requiredCredentials.length > 0) {
    kinds.push('credential');
  }
  if (needs.web) kinds.push('web');
  return kinds;
}
