// The credentials a run gets (ADR-0012 §4 and §7; FR-07.06–FR-07.08, FR-07.11; P08 point 0.7): the
// ones its agent holds (its own grants and, for a process running as a person, that person's), or
// for a bare lane the names its assignment lists, each passed under its variable when its
// `credentials.toml` scope covers the task's project and no project it belongs to keeps it from
// the lane's vendor (`allowed_vendors`). A held credential with no value refuses the start. A
// copied file (`kind = "file"`) isn't a variable; the setup recipe copies it (FR-07.09).
import { parseAgentRef, type AgentRef } from '../agents/names.js';
import { AppError } from '../errors.js';
import { credentialEnv, readCredentials, type CredentialEntry } from '../grants/credentials.js';
import { holds } from '../grants/grants.js';
import type { Ledger } from '../ledger/ledger.js';
import { allowedCompanies, outsiders } from '../limits/companies.js';
import { COMMAND, ENV_PREFIX } from '../name.js';
import type { CredentialValues } from './values.js';
import { knownCredentials } from './values.js';

/** One credential given to a run: its name, the variable it's passed under, and its value. */
export interface GivenCredential {
  name: string;
  env: string;
  value: string;
}

/** What a run's environment gets of the credentials. */
export interface RunCredentials {
  given: GivenCredential[];
  /**
   * The `kind = "file"` credentials it holds, in scope and allowed for the lane's vendor, with
   * their source: the recipe copies them in (FR-07.09).
   */
  files: { name: string; source: string }[];
  /** Every file credential's source, held or not, by name. */
  sources: Map<string, string>;
  /**
   * Every known credential's variable: none of them reaches the run unless given, and an adapter
   * can't set one (ADR-0012 §4).
   */
  known: string[];
}

export interface RunCredentialInput {
  agent: AgentRef;
  /** The task's project (a wake run's goal's); none for work outside any project. */
  project?: string | undefined;
  /** The vendor of the run's lane. */
  vendor: string;
  /** Who runs the lane's model, when that is known; it must be allowed too. */
  runBy?: string | undefined;
  /** A bare lane's: the names its assignment lists (FR-07.08). */
  named?: readonly string[] | undefined;
}

export interface RunCredentialDeps {
  ledger: Ledger;
  home: string;
  /** The serving process's values; with none, nothing held has a value. */
  values?: CredentialValues | undefined;
}

/** The names `agent` holds as credentials now: its own, and its person's when it runs as one. */
export async function heldCredentials(ledger: Ledger, agent: AgentRef): Promise<string[]> {
  const holding = await holds(ledger, agent);
  return [
    ...new Set(
      [...holding.own, ...holding.fromPerson]
        .filter((grant) => grant.kind === 'credential')
        .map((grant) => grant.name),
    ),
  ].sort();
}

/** A variable only the harness sets: the PATH and its own prefix. */
function reservedVariable(name: string): boolean {
  const upper = name.toUpperCase();
  return upper === 'PATH' || upper.startsWith(ENV_PREFIX.toUpperCase());
}

/**
 * The credentials of a run (FR-07.06): each held one its scope lets through, with its value; or
 * why the run can't start.
 */
export async function runCredentials(
  deps: RunCredentialDeps,
  input: RunCredentialInput,
): Promise<{ credentials: RunCredentials } | { refused: string }> {
  const held =
    input.agent === 'bare'
      ? [...new Set(input.named ?? [])].sort()
      : await heldCredentials(deps.ledger, input.agent);
  let entries: Map<string, CredentialEntry>;
  let known: string[];
  try {
    entries = await readCredentials(deps.home);
    known = (await knownCredentials(deps.ledger, deps.home)).map((request) => request.env);
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    if (held.length === 0) {
      return { credentials: { given: [], files: [], sources: new Map(), known: [] } };
    }
    return { refused: `its credentials can't be given: ${error.message}` };
  }
  const vendors = new Map<string, string[] | undefined>();
  /** The vendors `project` allows, or undefined when it doesn't limit them (FR-07.07). */
  const allowed = async (project: string): Promise<string[] | undefined> => {
    if (!vendors.has(project)) {
      vendors.set(project, await allowedCompanies(deps.ledger, project));
    }
    return vendors.get(project);
  };
  const lane = { vendor: input.vendor, run_by: input.runBy };
  const given: GivenCredential[] = [];
  const files: RunCredentials['files'] = [];
  const missing: string[] = [];
  for (const name of held) {
    const entry = entries.get(name);
    // Its scope covers the task's project (FR-07.03).
    if (
      entry?.projects &&
      (input.project === undefined || !entry.projects.includes(input.project))
    ) {
      continue;
    }
    // No project it's for keeps it from the lane's vendor (FR-07.07).
    const projects = new Set([
      ...(input.project ? [input.project] : []),
      ...(entry?.projects ?? []),
    ]);
    let kept = false;
    for (const project of projects) {
      const vendorsAllowed = await allowed(project);
      if (outsiders(vendorsAllowed, lane).length > 0)
        kept = true;
    }
    if (kept) continue;
    if (entry?.kind === 'file') {
      files.push({ name, source: entry.source! });
      continue;
    }
    const env = credentialEnv(name, entry);
    if (reservedVariable(env)) {
      return {
        refused: `credential ${name} would be passed as ${env}, which only ${COMMAND} sets; give it another variable in credentials.toml`,
      };
    }
    const value = deps.values?.get(name)?.value;
    if (value === undefined || value === '') {
      missing.push(name);
      continue;
    }
    given.push({ name, env, value });
  }
  if (missing.length > 0) {
    const who = parseAgentRef(input.agent)?.name ?? 'the bare lane';
    return {
      refused: `${who} holds ${missing.join(', ')}, which has no value: run \`${COMMAND} credential set ${missing[0]}\``,
    };
  }
  const sources = new Map(
    [...entries]
      .filter(([, entry]) => entry.kind === 'file' && entry.source !== undefined)
      .map(([name, entry]) => [name, entry.source!]),
  );
  return { credentials: { given, files, sources, known: [...new Set(known)] } };
}
