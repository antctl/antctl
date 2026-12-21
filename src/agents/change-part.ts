// Changing one person or process by command (FR-14.22 to FR-14.24, P39): `person set`, `rule
// add|rm` and `process set`. The part is read back from the colony as a fleet part, changed, and
// written through the same checks as a fleet apply (one part, all or nothing, file history and the
// ledger). Who may change it is as for `person add-project` (FR-14.18): you, its creator, the part
// itself, or a process running as the person.
import { AppError, RefusedError } from '../errors.js';
import { holds } from '../grants/grants.js';
import { applyFleet, planFleet, type FleetApplied, type FleetEnv } from '../fleets/apply.js';
import {
  parseFleet,
  type FleetFile,
  type FleetPart,
  type FleetPerson,
  type FleetProcess,
} from '../fleets/file.js';
import { buildFleet } from '../fleets/save.js';
import type { Ledger } from '../ledger/ledger.js';

export type PartOf<K extends 'person' | 'process'> = K extends 'person'
  ? FleetPerson
  : FleetProcess;

/** A person or process as the colony holds it now, as a fleet part. */
export async function currentPart<K extends 'person' | 'process'>(
  home: string,
  ledger: Ledger,
  kind: K,
  name: string,
): Promise<FleetPart<PartOf<K>>> {
  const row = await ledger.agent(name);
  if (!row || row.kind !== kind) throw new AppError(`there's no ${kind} ${name}`);
  if (row.retiredAt !== null) throw new RefusedError(`${kind} ${name} is retired`);
  const built = await buildFleet({ home, ledger }, 'current');
  const fleet = parseFleet(built.text, 'your colony');
  const parts = (kind === 'person' ? fleet.persons : fleet.processes) as FleetPart<PartOf<K>>[];
  const part = parts.find((one) => one.value.name === name);
  if (part === undefined) {
    const why = built.skipped.find((line) => line.startsWith(`${kind} ${name}:`));
    throw new AppError(`${kind} ${name}'s files can't be read${why ? `: ${why}` : ''}`);
  }
  return part;
}

/** Refused, and recorded, unless the caller may change this part. */
export async function checkMayChange(
  ledger: Ledger,
  kind: 'person' | 'process',
  name: string,
  command: string,
): Promise<void> {
  const row = await ledger.agent(name);
  if (!row || row.kind !== kind) throw new AppError(`there's no ${kind} ${name}`);
  const caller = ledger.callerRef();
  const self = `${kind}:${name}`;
  const runsAs =
    kind === 'person' && caller?.startsWith('process:') === true
      ? (await holds(ledger, caller)).as?.name
      : undefined;
  if (caller === 'you' || caller === self || caller === row.creator || runsAs === name) return;
  const why = `only you, ${name}'s creator (${row.creator}), ${name} itself${kind === 'person' ? ' or a process running as it' : ''} can change it, not ${caller ?? 'this caller'}`;
  await ledger.recordCommandRefusal({ command, why });
  throw new RefusedError(why);
}

/** What a change did. */
export interface PartChanged {
  /** What changed, in words; empty when it already was so. */
  changes: string[];
  applied?: FleetApplied;
}

/** Changes one part with `change` and writes it, checked like a fleet; refused on any error. */
export async function changePart<K extends 'person' | 'process'>(
  env: FleetEnv,
  kind: K,
  name: string,
  command: string,
  change: (value: PartOf<K>) => void,
): Promise<PartChanged> {
  await checkMayChange(env.ledger, kind, name, command);
  const part = await currentPart(env.home, env.ledger, kind, name);
  const value = structuredClone(part.value);
  change(value);
  const changed: FleetPart<PartOf<K>> = { value, section: part.section, lineOf: () => undefined };
  const file: FleetFile = {
    origin: command,
    persons: kind === 'person' ? [changed as FleetPart<FleetPerson>] : [],
    processes: kind === 'process' ? [changed as FleetPart<FleetProcess>] : [],
    flows: [],
    findings: [],
  };
  const plan = await planFleet(env, file);
  if (plan.errors > 0) {
    const errors = plan.findings.filter((one) => one.level === 'error');
    throw new RefusedError(
      `${kind} ${name} wasn't changed: ${errors.map((one) => one.what).join('; ')}`,
      { fix: errors[0]?.fix ?? 'fix it and run the command again' },
    );
  }
  const changes = plan.parts.flatMap((one) => one.changes);
  if (changes.length === 0) return { changes };
  return { changes, applied: await applyFleet(env, plan) };
}
