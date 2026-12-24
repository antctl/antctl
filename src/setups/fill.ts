// Fills a ready setup in: each model, answer and the project goes into its fleet file as one TOML
// value before the file is parsed, so an answer is never read as TOML. Parts are renamed on the
// parsed fleet, never in text. Writes nothing.
import { AppError, UsageError } from '../errors.js';
import { formatTomlValue } from '../files/toml-edit.js';
import { parseFleet, type FleetFile } from '../fleets/file.js';
import { placeholders, replacePlaceholders, type Placeholder } from './placeholders.js';
import type { Setup } from './read.js';

export interface FillValues {
  /** Each model slot's lane. */
  models: Record<string, string>;
  /** Each blank's answer. */
  blanks: Record<string, string>;
  project?: string;
  /** New names for parts: `<part>` to `<new name>`. */
  names?: Record<string, string>;
}

export interface PartNames {
  persons: string[];
  processes: string[];
  flows: string[];
}

type Table = Record<string, unknown>;

function isTable(value: unknown): value is Table {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(values: Record<string, string>, key: string): string | undefined {
  return Object.hasOwn(values, key) ? values[key] : undefined;
}

function valueOf(placeholder: Placeholder, values: FillValues): string | undefined {
  switch (placeholder.kind) {
    case 'model':
      return own(values.models, placeholder.of);
    case 'blank':
      return own(values.blanks, placeholder.of);
    case 'project':
      return values.project;
    default:
      return undefined;
  }
}

function missing(setup: Setup, written: string): AppError {
  return new AppError(`${setup.fullName}: there's no value for ${written}`, {
    fix: 'give it a model or an answer',
  });
}

/** The names of the fleet's parts, as they are now. */
function namesOf(fleet: FleetFile): PartNames {
  return {
    persons: fleet.persons.map((part) => part.value.name),
    processes: fleet.processes.map((part) => part.value.name),
    flows: fleet.flows.map((flow) => flow.name),
  };
}

/** Each part's name after `names`; refuses a part the setup hasn't and two ending up alike. */
function renamed(setup: Setup, parts: PartNames, names: Record<string, string>): PartNames {
  const all = [...parts.persons, ...parts.processes, ...parts.flows];
  for (const part of Object.keys(names)) {
    if (!all.includes(part)) {
      throw new UsageError(`${setup.fullName} has no part named "${part}"`, {
        fix: `its parts: ${all.join(', ')}`,
      });
    }
  }
  const to = (name: string): string => own(names, name) ?? name;
  const out = {
    persons: parts.persons.map(to),
    processes: parts.processes.map(to),
    flows: parts.flows.map(to),
  };
  for (const set of [[...out.persons, ...out.processes], out.flows]) {
    const twice = set.find((name, at) => set.indexOf(name) !== at);
    if (twice !== undefined) {
      throw new UsageError(`two parts of ${setup.fullName} would be named "${twice}"`, {
        fix: 'give each its own name',
      });
    }
  }
  return out;
}

/** Renames the fleet's parts, with every mention of them. */
function rename(setup: Setup, fleet: FleetFile, names: Record<string, string>): void {
  const parts = namesOf(fleet);
  renamed(setup, parts, names);
  // Persons and processes are what mentions name; a flow is only its own name.
  const agents = new Set([...parts.persons, ...parts.processes]);
  const agent = (name: string): string => (agents.has(name) ? (own(names, name) ?? name) : name);
  const actor = (value: unknown): unknown => {
    if (typeof value !== 'string') return value;
    const prefix = value.startsWith('person:') ? 'person:' : '';
    return `${prefix}${agent(value.slice(prefix.length))}`;
  };
  const limits = (table: Table | undefined): void => {
    if (!isTable(table)) return;
    if (Array.isArray(table['can_assign'])) table['can_assign'] = table['can_assign'].map(actor);
    if (table['proposals_to'] !== undefined) table['proposals_to'] = actor(table['proposals_to']);
  };
  for (const part of fleet.persons) {
    part.value.name = own(names, part.value.name) ?? part.value.name;
    part.section = `person ${part.value.name}`;
    limits(part.value.limits);
  }
  for (const part of fleet.processes) {
    part.value.name = own(names, part.value.name) ?? part.value.name;
    part.section = `process ${part.value.name}`;
    part.value.reportTo = agent(part.value.reportTo);
    if (part.value.as !== undefined) part.value.as = agent(part.value.as);
    limits(part.value.limits);
  }
  for (const flow of fleet.flows) {
    flow.name = own(names, flow.name) ?? flow.name;
    flow.table['name'] = flow.name;
    flow.section = `flow ${flow.name}`;
    const steps = Array.isArray(flow.table['step']) ? flow.table['step'] : [];
    for (const step of steps) {
      if (!isTable(step)) continue;
      const who = step['who'];
      if (isTable(who) && Array.isArray(who['pick'])) who['pick'] = who['pick'].map(actor);
      else if (who !== undefined) step['who'] = actor(who);
    }
  }
}

/** How the setup is started, with its parts' names filled in. */
function startText(setup: Setup, parts: PartNames, names: Record<string, string>): string {
  const all = [...parts.persons, ...parts.processes, ...parts.flows];
  return replacePlaceholders(setup.setup.start, (placeholder, written) => {
    if (placeholder.kind !== 'name' || !all.includes(placeholder.of)) {
      throw new AppError(`${setup.fullName}: its start names no part of it with ${written}`, {
        fix: `use {{name:<part>}} with one of ${all.join(', ')}`,
      });
    }
    return own(names, placeholder.of) ?? placeholder.of;
  });
}

/**
 * The setup's fleet with every placeholder filled, and how to start it. `text` is the filled fleet
 * file as written; new `names` are in `fleet` and `start` only.
 */
export function fillSetup(
  setup: Setup,
  values: FillValues,
): { text: string; fleet: FleetFile; start: string } {
  const text = replacePlaceholders(setup.source, (placeholder, written) => {
    const value = valueOf(placeholder, values);
    if (value === undefined) throw missing(setup, written);
    return formatTomlValue(value);
  });
  const fleet = parseFleet(text, setup.fullName);
  const names = values.names ?? {};
  const parts = namesOf(fleet);
  const start = startText(setup, parts, names);
  rename(setup, fleet, names);
  return { text, fleet, start };
}

/** Every part the setup would make, after renaming; needs no models or answers. */
export function partNames(setup: Setup, names: Record<string, string> = {}): PartNames {
  const text = replacePlaceholders(setup.source, () => formatTomlValue('stand-in'));
  return renamed(setup, namesOf(parseFleet(text, setup.fullName)), names);
}

/** Whether the setup puts the current folder's project in its fleet. */
export function usesProject(setup: Setup): boolean {
  return placeholders(setup.source).some((one) => one.kind === 'project');
}
