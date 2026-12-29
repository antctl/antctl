// Reading grants (FR-03.18, FR-01.09, ADR-0012 §3; P05 points 0.9, 0.11): the current ones are
// worked out from their rows on every read, never from a cache, each row checked first. An agent
// holds its own grants; a process running as a person (an `as` grant) also holds that person's
// credentials and sites. A process whose `as` person was retired is held, not run, until it's
// granted `as` another person or is retired (P05 point 0.13).
import { parseAgentRef } from '../agents/names.js';
import { GRANT_EVENTS, writtenAt, type HistoryRow, type Ledger } from '../ledger/ledger.js';
import { formatTomlValue } from '../files/toml-edit.js';
import type { Setter } from '../limits/rules.js';

/** The kinds of grant: a credential, a site's login, or running as a person (DESIGN A2). */
export const GRANT_KINDS = ['credential', 'site', 'as'] as const;
export type GrantKind = (typeof GRANT_KINDS)[number];

export function isGrantKind(kind: string): kind is GrantKind {
  return (GRANT_KINDS as readonly string[]).includes(kind);
}

/** One grant as it holds now. */
export interface GrantEntry {
  kind: GrantKind;
  /** The credential's name, the site's host, or the person's name. */
  name: string;
  giver: Setter;
  /** The row that gave it, and when it was first written. */
  row: string;
  at: string;
  /** The retired giver it passed from (P05 point 0.13). */
  passedFrom?: Setter;
}

/** One agent's grants, and whether it's held because the person it ran as was retired. */
export interface AgentGrants {
  grants: Map<string, GrantEntry>;
  held?: { person: string; at: string };
}

/** The key of a grant in an agent's map. */
export function grantKey(kind: GrantKind, name: string): string {
  return `${kind}:${name}`;
}

/** Applies one grant row to `agent`. */
function apply(agent: AgentGrants, row: HistoryRow): void {
  const body = row.body as Record<string, unknown>;
  const kind = typeof body.kind === 'string' && isGrantKind(body.kind) ? body.kind : undefined;
  const name = typeof body.name === 'string' ? body.name : undefined;
  if (kind === undefined || name === undefined) return;
  const key = grantKey(kind, name);
  if (row.type === GRANT_EVENTS.given) {
    agent.grants.set(key, {
      kind,
      name,
      giver: (typeof body.giver === 'string' ? body.giver : 'you') as Setter,
      row: row.id,
      at: writtenAt(row),
    });
    if (kind === 'as') delete agent.held;
  } else if (row.type === GRANT_EVENTS.revoked) {
    agent.grants.delete(key);
    if (kind === 'as' && body.retired === true) agent.held = { person: name, at: writtenAt(row) };
  } else if (row.type === GRANT_EVENTS.passed) {
    const held = agent.grants.get(key);
    if (held && held.giver === body.from && typeof body.to === 'string') {
      agent.grants.set(key, { ...held, giver: body.to as Setter, passedFrom: held.giver });
    }
  }
}

/**
 * The current grants of each of `agents` (`person:<name>`, `process:<name>`), from checked rows;
 * with `until` (ISO-8601), the grants held then.
 */
export async function grantsOf(
  ledger: Ledger,
  agents: readonly string[],
  until?: string,
): Promise<Map<string, AgentGrants>> {
  const out = new Map(agents.map((ref) => [ref, { grants: new Map() } as AgentGrants]));
  for (const row of await ledger.grantRows(agents)) {
    if (until !== undefined && writtenAt(row) > until) continue;
    const ref = (row.body as { agent?: unknown }).agent;
    const agent = typeof ref === 'string' ? out.get(ref) : undefined;
    if (agent) apply(agent, row);
  }
  return out;
}

/** What an agent holds: its own grants, and a process's person's, when it runs as one. */
export interface Holding {
  ref: string;
  own: GrantEntry[];
  /** The `as` grant, for a process running as a person. */
  as?: GrantEntry;
  /** The credentials and sites it holds through that person (FR-01.09). */
  fromPerson: GrantEntry[];
  /** Held: the person it ran as was retired (P05 point 0.13). */
  held?: { person: string; at: string };
}

/** What `ref` holds now (P05 point 0.11). */
export async function holds(ledger: Ledger, ref: string): Promise<Holding> {
  return (await holdingsOf(ledger, [ref])).get(ref)!;
}

/** `holds` of each of `refs`: their grants in one read, the persons they run as in another. */
export async function holdingsOf(
  ledger: Ledger,
  refs: readonly string[],
): Promise<Map<string, Holding>> {
  const out = new Map<string, Holding>();
  for (const [ref, agent] of await grantsOf(ledger, refs)) {
    const own = [...agent.grants.values()];
    const as = own.find((grant) => grant.kind === 'as');
    const holding: Holding = { ref, own, fromPerson: [] };
    if (agent.held) holding.held = agent.held;
    if (as) holding.as = as;
    out.set(ref, holding);
  }
  const running = [...out.values()].filter((holding) => holding.as);
  const persons = await grantsOf(ledger, [
    ...new Set(running.map((holding) => `person:${holding.as!.name}`)),
  ]);
  for (const holding of running) {
    holding.fromPerson = [...persons.get(`person:${holding.as!.name}`)!.grants.values()].filter(
      (grant) => grant.kind !== 'as',
    );
  }
  return out;
}

/** True when `holding` holds `kind` `name`: its own, or a credential or site through its person. */
export function holdsGrant(holding: Holding, kind: GrantKind, name: string): boolean {
  const match = (grant: GrantEntry): boolean => grant.kind === kind && grant.name === name;
  return holding.own.some(match) || (kind !== 'as' && holding.fromPerson.some(match));
}

/** A grant as people read it: `credential deploy-token`, `site example.com`, `as reviewer`. */
export function grantText(kind: GrantKind, name: string): string {
  return `${kind} ${name}`;
}

/** Who a giver is, in messages and comments. */
export function giverText(giver: Setter): string {
  return giver === 'you' ? 'you' : giver;
}

/**
 * The readable copy's `[grants]` lines (ADR-0012 §3): each list with who gave each item, and for a
 * process running as a person, what it holds through that person as a comment.
 */
export function grantLines(holding: Pick<Holding, 'own' | 'fromPerson' | 'as'>): string[] {
  const lines: string[] = [];
  for (const [key, kind] of [
    ['credentials', 'credential'],
    ['sites', 'site'],
  ] as const) {
    const grants = holding.own
      .filter((grant) => grant.kind === kind)
      .sort((a, b) => (a.name < b.name ? -1 : 1));
    const givers = grants.map((grant) => `${grant.name} given by ${giverText(grant.giver)}`);
    lines.push(
      `${key} = ${formatTomlValue(grants.map((grant) => grant.name))}${givers.length > 0 ? `  # ${givers.join('; ')}` : ''}`,
    );
  }
  if (holding.as && holding.fromPerson.length > 0) {
    const names = holding.fromPerson.map((grant) => grantText(grant.kind, grant.name));
    lines.push(`# and through person:${holding.as.name}, which it runs as: ${names.join(', ')}`);
  }
  return lines;
}

/** The name `ref` stands for, when it's a person or process. */
export function agentName(ref: string): string | undefined {
  return parseAgentRef(ref)?.name;
}
